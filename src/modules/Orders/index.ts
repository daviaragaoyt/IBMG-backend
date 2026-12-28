import { Router, RequestHandler } from 'express';
import { prisma } from '../../lib/prisma';
import crypto from 'crypto';
import rateLimit from 'express-rate-limit';
import { z } from 'zod';
import { PersonType, Prisma } from '@prisma/client';
import { mpPayment, mpRefund } from '../../lib/mercadopago';
import { requireStaff, getStaff } from '../../lib/auth';
import { changeStock, loadSaleItems, InvalidItemsError } from '../../lib/saleItems';
import { enviarEmail, emailCodigoPedido } from '../../lib/email';

const router = Router();

// ============================================================================
// 1. ESTOQUE, EXPIRAÇÃO DO PIX E PAGAMENTO
// ============================================================================

// Quanto tempo o QR Code do Pix vale. Depois disso o pedido expira e o estoque volta.
const PIX_EXPIRATION_MINUTES = 30;
// Folga extra antes de expirar no banco (o MP pode demorar um pouco para avisar).
const PIX_EXPIRATION_MARGIN_MINUTES = 10;
// O Mercado Pago recusa prazo menor que 30 min contados da chegada do pedido lá.
// Pedir exatos 30 falha pelos segundos do caminho (ou por relógio adiantado/atrasado).
const MP_EXPIRATION_MINUTES = PIX_EXPIRATION_MINUTES + 5;

// Muda o pedido para CANCELED/EXPIRED e devolve o estoque.
// Só mexe se o status atual estiver em `fromStatuses`; o updateMany garante que,
// se duas requisições chegarem juntas, só uma devolve o estoque.
async function cancelSale(saleId: string, newStatus: 'CANCELED' | 'EXPIRED', fromStatuses: string[]) {
    return prisma.$transaction(async (tx) => {
        const { count } = await tx.sale.updateMany({
            where: { id: saleId, status: { in: fromStatuses } },
            data: { status: newStatus }
        });
        if (count === 0) return false;

        const items = await tx.saleItem.findMany({ where: { saleId } });
        await changeStock(tx, items, 1);
        return true;
    });
}

// Marca o pedido como PAGO. Se ele já tinha expirado (Pix pago em cima da hora),
// tira o estoque de novo, porque a expiração tinha devolvido.
async function markSalePaid(saleId: string, paymentId: string) {
    return prisma.$transaction(async (tx) => {
        const sale = await tx.sale.findUnique({ where: { id: saleId }, include: { items: true } });
        if (!sale || (sale.status !== 'PENDING' && sale.status !== 'EXPIRED')) return false;

        const { count } = await tx.sale.updateMany({
            where: { id: saleId, status: sale.status },
            data: { status: 'PAID', externalId: paymentId }
        });
        if (count === 0) return false;

        if (sale.status === 'EXPIRED') await changeStock(tx, sale.items, -1);
        return true;
    });
}

function isPixPastDeadline(timestamp: Date) {
    const limit = (PIX_EXPIRATION_MINUTES + PIX_EXPIRATION_MARGIN_MINUTES) * 60_000;
    return Date.now() - timestamp.getTime() > limit;
}

const isRefunded = (status?: string) => status === 'refunded' || status === 'charged_back';

/** Erro que o staff precisa ler (vira resposta 400 com esta mensagem). */
class OrderError extends Error { }

// Devolve ao cliente o valor inteiro de um pagamento. Pode ser chamada de novo sem devolver duas vezes.
async function refundPayment(paymentId: string) {
    const payment = await mpPayment.get({ id: paymentId });
    if (isRefunded(payment.status)) return;
    if (payment.status !== 'approved') throw new Error(`pagamento está como "${payment.status}"`);

    try {
        const refund = await mpRefund.total({ payment_id: paymentId });
        if (refund.status === 'rejected' || refund.status === 'cancelled') throw new Error('estorno recusado');
    } catch (err) {
        // Pode ter dado certo lá e a resposta ter se perdido: confere antes de dizer que falhou
        const after = await mpPayment.get({ id: paymentId }).catch(() => null);
        if (!isRefunded(after?.status)) throw err;
    }
}

// Conclui o estorno. A peça volta ao estoque, menos quando o cliente já a levou
// (estorno feito direto no Mercado Pago ou contestação de um pedido entregue).
async function finishRefund(saleId: string) {
    return prisma.$transaction(async (tx) => {
        const { count } = await tx.sale.updateMany({
            where: { id: saleId, status: { in: ['PAID', 'REFUNDING'] } },
            data: { status: 'REFUNDED' }
        });
        if (count > 0) {
            await changeStock(tx, await tx.saleItem.findMany({ where: { saleId } }), 1);
            return true;
        }
        const delivered = await tx.sale.updateMany({ where: { id: saleId, status: 'DELIVERED' }, data: { status: 'REFUNDED' } });
        return delivered.count > 0;
    });
}

// Cancela um pedido já pago: devolve o dinheiro (se veio pelo site) e a peça ao estoque.
async function refundSale(sale: { id: string; status: string; externalId: string | null }) {
    // Venda de balcão: o dinheiro é devolvido em mãos
    if (!sale.externalId) return cancelSale(sale.id, 'CANCELED', ['PAID', 'DELIVERED']);

    // "Trava" o pedido, para ninguém entregar a peça enquanto o dinheiro é devolvido
    const { count } = await prisma.sale.updateMany({
        where: { id: sale.id, status: { in: ['PAID', 'DELIVERED', 'REFUNDING'] } },
        data: { status: 'REFUNDING' }
    });
    if (count === 0) return false;

    try {
        await refundPayment(sale.externalId);
    } catch (err: any) {
        console.error('❌ Estorno falhou:', err?.message, JSON.stringify(err?.cause ?? ''));
        await prisma.sale.updateMany({
            where: { id: sale.id, status: 'REFUNDING' },
            data: { status: sale.status === 'DELIVERED' ? 'DELIVERED' : 'PAID' }
        });
        throw new OrderError(`O Mercado Pago não fez o estorno (${err?.message || 'sem detalhes'}). O pedido continua pago. Confira se há saldo na conta e tente de novo.`);
    }
    await finishRefund(sale.id);
    return true;
}

// Envia ao comprador (se ele deixou e-mail) o código de retirada. Nunca derruba o fluxo:
// um erro no e-mail não pode travar a confirmação do pagamento.
async function notificarCodigo(saleId: string) {
    try {
        const sale = await prisma.sale.findUnique({
            where: { id: saleId },
            include: { items: { include: { product: true } }, person: true },
        });
        if (!sale?.person?.email || !sale.orderCode) return;
        const { subject, html } = emailCodigoPedido({
            orderCode: sale.orderCode,
            buyerName: sale.buyerName,
            total: Number(sale.total),
            status: sale.status,
            items: sale.items.map(i => ({ quantity: i.quantity, size: i.size, product: i.product })),
        });
        await enviarEmail({ to: sale.person.email, subject, html });
    } catch (err: any) {
        console.error('✉️  Não foi possível enviar o código do pedido:', err?.message);
    }
}

// Aplica no pedido o que o Mercado Pago informou sobre o pagamento.
async function applyPayment(saleId: string, payment: { id?: number | string; status?: string }) {
    if (isRefunded(payment.status)) {
        if (await finishRefund(saleId)) console.log('↩️ Pagamento devolvido pelo Mercado Pago. Pedido atualizado.');
        return;
    }
    if (payment.status !== 'approved') return;

    try {
        if (await markSalePaid(saleId, String(payment.id))) { await notificarCodigo(saleId); return; }
    } catch (err) {
        if (!(err instanceof InvalidItemsError)) throw err; // expirou e a peça já foi vendida: segue para devolver
    }

    // Pagou um pedido que não dá mais para atender: devolve o dinheiro
    const sale = await prisma.sale.findUnique({ where: { id: saleId } });
    if (sale?.status !== 'CANCELED' && sale?.status !== 'EXPIRED') return;
    await refundPayment(String(payment.id));
    await prisma.sale.updateMany({ where: { id: saleId, status: { in: ['CANCELED', 'EXPIRED'] } }, data: { status: 'REFUNDED' } });
    console.warn(`↩️ Pedido ${sale.orderCode} foi pago depois de encerrado. Dinheiro devolvido.`);
}

// Fecha os Pix online que passaram do prazo. Antes, pergunta ao Mercado Pago se foi pago:
// a pessoa pode ter pago e fechado o site, e o aviso (webhook) pode ter se perdido.
// O backend roda na Vercel (sem processo rodando o tempo todo), então isso é
// chamado "de carona" nas rotas mais usadas em vez de um setInterval.
async function expireOldPixOrders() {
    try {
        const limitDate = new Date(Date.now() - (PIX_EXPIRATION_MINUTES + PIX_EXPIRATION_MARGIN_MINUTES) * 60_000);
        const oldOrders = await prisma.sale.findMany({
            where: {
                status: 'PENDING',
                paymentMethod: 'PIX',
                timestamp: { lt: limitDate }
            },
            select: { id: true, orderCode: true, externalId: true },
            take: 20
        });

        await Promise.all(oldOrders.map(async order => {
            try {
                // Sem id: o QR Code nem chegou a ser gerado (o pedido parou no meio)
                const payment = order.externalId ? await mpPayment.get({ id: order.externalId }) : null;
                if (payment && (payment.status === 'approved' || isRefunded(payment.status))) return await applyPayment(order.id, payment);
            } catch (err: any) {
                // Sem resposta do Mercado Pago não dá para saber: deixa para a próxima vez
                if (err?.status !== 404) return console.error(`Não deu para conferir o pedido ${order.orderCode}:`, err?.message);
            }
            const expired = await cancelSale(order.id, 'EXPIRED', ['PENDING']);
            if (expired) console.log(`⌛ Pedido ${order.orderCode} expirou. Estoque devolvido.`);
        }));
    } catch (err) {
        console.error('Erro ao expirar pedidos Pix:', err);
    }
}

// Confere se o webhook veio mesmo do Mercado Pago (header x-signature).
// Doc: https://www.mercadopago.com.br/developers/pt/docs/your-integrations/notifications/webhooks
function isValidMercadoPagoSignature(req: any) {
    const secret = process.env.MP_WEBHOOK_SECRET?.trim();
    if (!secret) {
        console.warn('⚠️ MP_WEBHOOK_SECRET não configurada: webhook aceito SEM verificar assinatura.');
        return true;
    }

    const signature = req.headers['x-signature'];
    const requestId = req.headers['x-request-id'];
    if (typeof signature !== 'string') return false;

    // O header vem assim: "ts=1704908010,v1=618c85345248dd8..."
    let ts = '';
    let v1 = '';
    for (const part of signature.split(',')) {
        const [key, value] = part.split('=').map((x: string) => x.trim());
        if (key === 'ts') ts = value;
        if (key === 'v1') v1 = value;
    }
    if (!ts || !v1) return false;

    // Monta o "manifest" exatamente no formato que o Mercado Pago assinou
    const dataId = String(req.query['data.id'] ?? req.body?.data?.id ?? '').toLowerCase();
    let manifest = '';
    if (dataId) manifest += `id:${dataId};`;
    if (typeof requestId === 'string') manifest += `request-id:${requestId};`;
    manifest += `ts:${ts};`;

    const expected = crypto.createHmac('sha256', secret).update(manifest).digest('hex');

    // timingSafeEqual compara sem "vazar" pelo tempo de resposta quantos caracteres bateram
    const a = Buffer.from(expected);
    const b = Buffer.from(v1);
    return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// ============================================================================
// 2. WEBHOOK MERCADO PAGO
// ============================================================================
router.post('/webhook/mercadopago', async (req, res) => {
    try {
        if (!isValidMercadoPagoSignature(req)) {
            console.warn('🚫 Webhook MP com assinatura inválida. Ignorado.');
            return res.sendStatus(401);
        }

        const { type, data } = req.body;
        // O Mercado Pago envia 'action' ou 'type'. Se for 'payment', verificamos.

        const paymentId = data?.id || req.query.id;
        const topic = type || req.query.topic; // topic pode vir na URL

        console.log('🥑 Webhook MP:', topic, paymentId);

        // Ajuste: MP manda topic='payment' na query string muitas vezes
        // Se topic for payment ou action for payment.created/updated
        if ((topic === 'payment' || req.body.action?.startsWith('payment')) && paymentId) {
            let payment;
            try {
                payment = await mpPayment.get({ id: String(paymentId) });
            } catch (err: any) {
                if (err?.status === 404) return res.sendStatus(200); // o botão "simular" do painel manda um id que não existe
                throw err;
            }

            // Pelo id do pagamento; ou pelo código, se o aviso chegou antes de o id ser gravado
            const sale = await prisma.sale.findUnique({ where: { externalId: String(payment.id) } })
                ?? (payment.external_reference
                    ? await prisma.sale.findFirst({ where: { orderCode: payment.external_reference, externalId: null, status: 'PENDING', paymentMethod: 'PIX' } })
                    : null);
            if (sale) await applyPayment(sale.id, payment);
        }

        res.sendStatus(200);
    } catch (err: any) {
        console.error('❌ Erro webhook:', err.message);
        res.sendStatus(500);
    }
});

// ============================================================================
// 3. CRIAR PEDIDO (HÍBRIDO: ONLINE + STAFF)
// ============================================================================
// Cada pedido online segura estoque por alguns minutos, então limita pedidos por IP.
// A folga é por causa do Wi-Fi da igreja; venda de staff (com token) não conta.
const checkoutLimiter = rateLimit({
    windowMs: 15 * 60_000,
    limit: 60,
    skip: req => Boolean(req.headers.authorization),
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Muitos pedidos seguidos. Aguarde alguns minutos.' }
});

// Reserva para pagar no balcão segura estoque sem pagamento, por isso tem limite
const MAX_RESERVED_ITEMS = 5;

const BuyerSchema = z.object({
    name: z.string().trim().min(3, 'Informe seu nome completo.').max(120),
    email: z.string().trim().toLowerCase().email('E-mail inválido.'),
    phone: z.coerce.string().transform(p => p.replace(/\D/g, '')).refine(p => p.length >= 10 && p.length <= 13, 'WhatsApp inválido.')
});

router.post('/', checkoutLimiter, async (req, res) => {
    try {
        const staff = await getStaff(req);

        // Mandou token e ele não vale (ex.: sessão de 12h expirou): pede login de novo,
        // em vez de tratar a venda de balcão como compra online e gerar uma cobrança.
        if (req.headers.authorization && !staff) {
            return res.status(401).json({ error: 'Sessão expirada. Faça login novamente.' });
        }

        await expireOldPixOrders(); // libera estoque preso antes de vender de novo

        const {
            name, email, phone, gender, // Dados do cliente
            items,
            paymentMethod, // online: 'PIX' ou 'BALCAO' (reserva) | staff no caixa: 'DINHEIRO', 'PIX' ou 'CARTAO'
            manualType,    // 'MEMBER' ou 'VISITOR' (Do Modal)
            personId       // ID se o staff selecionou alguém
        } = req.body;

        // --- A. Itens e total (preço SEMPRE do banco) ---
        const { items: saleItems, total } = await loadSaleItems(items);

        // --- B. Define Tipo de Comprador ---
        let buyerType: PersonType = 'VISITOR';
        let buyerPersonId: string | null = staff && personId ? String(personId) : null;

        if (manualType === 'MEMBER' || manualType === 'VISITOR') {
            buyerType = manualType;
        } else if (buyerPersonId) {
            const person = await prisma.person.findUnique({ where: { id: buyerPersonId } });
            if (person) buyerType = person.type;
        }

        const orderCode = Math.random().toString(36).substring(2, 8).toUpperCase();

        // --- C. BALCÃO (já nasce PAGO, por isso só staff) ---
        // Staff + PIX + e-mail do cliente = quer gerar a cobrança online (cai no D)
        const isReservation = paymentMethod === 'BALCAO';
        const wantsOnlinePix = paymentMethod === 'PIX' && Boolean(email);
        const isCounterSale = !isReservation && (staff ? !wantsOnlinePix : Boolean(paymentMethod) && paymentMethod !== 'PIX');

        if (isCounterSale) {
            if (!staff) return res.status(401).json({ error: 'Venda de balcão é só para staff.' });

            const sale = await prisma.$transaction(async (tx) => {
                await changeStock(tx, saleItems, -1);
                return tx.sale.create({
                    data: {
                        orderCode,
                        total,
                        status: 'PAID',
                        paymentMethod: paymentMethod || 'DINHEIRO',
                        buyerName: name || 'Balcão',
                        buyerPhone: phone ? String(phone).replace(/\D/g, '') : null,
                        buyerType,
                        buyerGender: gender || null,
                        personId: buyerPersonId,
                        items: { create: saleItems }
                    },
                    include: { items: { include: { product: true } } }
                });
            });

            return res.json({ sale: { ...sale, total: Number(sale.total) } });
        }

        // --- D. ROTA ONLINE (Mercado Pago) ---

        const parsedBuyer = BuyerSchema.safeParse({ name, email, phone });
        if (!parsedBuyer.success) return res.status(400).json({ error: parsedBuyer.error.issues[0].message });
        const buyer = parsedBuyer.data;

        // Rota pública: liga o pedido à pessoa, mas não altera o cadastro de quem já existe
        const existing = await prisma.person.findFirst({ where: { email: { equals: buyer.email, mode: 'insensitive' } } });
        const person = existing ?? await prisma.person.create({
            data: { ...buyer, type: buyerType, gender: gender || null }
        });
        if (!manualType) buyerType = person.type;

        if (isReservation) {
            if (saleItems.reduce((sum, i) => sum + i.quantity, 0) > MAX_RESERVED_ITEMS) {
                return res.status(400).json({ error: `Para pagar no balcão, o limite é de ${MAX_RESERVED_ITEMS} peças. Acima disso, pague com Pix.` });
            }
            const open = await prisma.sale.count({ where: { personId: person.id, status: 'PENDING', paymentMethod: 'BALCAO' } });
            if (open > 0) return res.status(400).json({ error: 'Já existe uma reserva em aberto com este e-mail. Pague no balcão ou escolha Pix.' });
        }

        // 1º reserva o estoque e grava o pedido (se faltar estoque, nem chega a gerar cobrança)
        const sale = await prisma.$transaction(async (tx) => {
            await changeStock(tx, saleItems, -1);
            return tx.sale.create({
                data: {
                    orderCode,
                    total,
                    status: 'PENDING',
                    paymentMethod: isReservation ? 'BALCAO' : 'PIX',
                    buyerName: buyer.name,
                    buyerPhone: buyer.phone,
                    buyerType,
                    buyerGender: gender || person.gender,
                    personId: person.id,
                    items: { create: saleItems }
                }
            });
        });

        if (isReservation) return res.json({ sale: { id: sale.id, orderCode, total, status: sale.status } });

        // 2º gera o Pix. Se o Mercado Pago falhar, cancela o pedido e devolve o estoque.
        const expiresAt = new Date(Date.now() + PIX_EXPIRATION_MINUTES * 60_000);
        try {
            const payment = await mpPayment.create({
                body: {
                    transaction_amount: total,
                    description: `Pedido ${orderCode} - IBMG`,
                    payment_method_id: 'pix',
                    // Depois disso o QR Code para de funcionar no banco do cliente
                    date_of_expiration: new Date(Date.now() + MP_EXPIRATION_MINUTES * 60_000).toISOString().replace('Z', '+00:00'),
                    payer: { email: buyer.email, first_name: buyer.name },
                    external_reference: orderCode
                }
            });

            const pix = payment.point_of_interaction?.transaction_data;
            if (!payment.id || !pix?.qr_code) throw new Error('Mercado Pago não devolveu o código Pix.');

            await prisma.sale.update({ where: { id: sale.id }, data: { externalId: String(payment.id) } });

            res.json({
                sale: { id: sale.id, orderCode, total, status: sale.status },
                pixData: {
                    paymentId: String(payment.id),
                    url: pix.qr_code_base64 ? `data:image/png;base64,${pix.qr_code_base64}` : null,
                    copyPaste: pix.qr_code,
                    expiresAt: expiresAt.toISOString()
                }
            });
        } catch (err: any) {
            await cancelSale(sale.id, 'CANCELED', ['PENDING']);
            console.error('❌ Mercado Pago não gerou o Pix:', err?.message, JSON.stringify(err?.cause ?? ''));
            // No site publicado o cliente vê só a mensagem genérica; rodando no PC, aparece o motivo
            const reason = process.env.VERCEL ? '' : ` [Mercado Pago: ${err?.message || err?.error || 'sem detalhes'}${err?.status ? `, ${err.status}` : ''}]`;
            res.status(502).json({ error: `Não foi possível gerar o Pix agora. Tente de novo em instantes.${reason}` });
        }

    } catch (err: any) {
        if (err instanceof InvalidItemsError) return res.status(400).json({ error: err.message });
        console.error('❌ Erro Criar Pedido:', err);
        res.status(500).json({ error: 'Erro interno.' });
    }
});

// ============================================================================
// 4. ROTAS DE STATUS E CONSULTA
// ============================================================================

router.get('/check-status/:paymentId', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    try {
        const { paymentId } = req.params;

        const localSale = await prisma.sale.findUnique({ where: { externalId: paymentId } });
        if (!localSale) return res.json({ status: 'PENDING' });

        let { status } = localSale;
        if (status === 'PENDING' || status === 'EXPIRED') {
            await applyPayment(localSale.id, await mpPayment.get({ id: paymentId }));
            status = (await prisma.sale.findUniqueOrThrow({ where: { id: localSale.id } })).status;
        }

        if (status === 'PAID' || status === 'DELIVERED') return res.json({ status: 'PAID', orderCode: localSale.orderCode });
        if (status === 'REFUNDING' || status === 'REFUNDED') return res.json({ status: 'REFUNDED' });
        if (status === 'EXPIRED' || status === 'CANCELED') return res.json({ status: 'EXPIRED' });

        // Não pagou e o prazo passou: expira e devolve o estoque
        if (isPixPastDeadline(localSale.timestamp)) {
            await cancelSale(localSale.id, 'EXPIRED', ['PENDING']);
            return res.json({ status: 'EXPIRED' });
        }

        return res.json({ status: 'PENDING' });
    } catch (err) {
        console.error(err);
        return res.json({ status: 'PENDING' });
    }
});

// Dinheiro e retirada: só as contas da loja (Livraria) e as sem departamento (administração)
const requireStore: RequestHandler = (req, res, next) => requireStaff(req, res, () => {
    const department = (req as any).staffUser?.department?.toUpperCase();
    if (!department || ['STORE', 'ADMIN'].includes(department)) return next();
    res.status(403).json({ error: 'Só a equipe da loja pode fazer isso.' });
});

// Reenviar o código de retirada para o e-mail que a pessoa usou na compra.
// Vai sempre para o e-mail informado (só a dona da caixa recebe), e responde a mesma
// mensagem exista ou não pedido, para não revelar quais e-mails compraram.
const reenvioLimiter = rateLimit({
    windowMs: 15 * 60_000,
    limit: 5,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Muitos pedidos de reenvio. Aguarde alguns minutos.' },
});

router.post('/reenviar-codigo', reenvioLimiter, async (req, res) => {
    const resposta = { ok: true, message: 'Se houver um pedido com esse e-mail, enviamos o código de retirada para ele.' };
    try {
        const email = z.string().trim().toLowerCase().email().safeParse(req.body?.email);
        if (!email.success) return res.status(400).json({ error: 'Informe um e-mail válido.' });

        const person = await prisma.person.findFirst({ where: { email: { equals: email.data, mode: 'insensitive' } } });
        if (person) {
            const sale = await prisma.sale.findFirst({
                where: { personId: person.id, status: { in: ['PAID', 'PENDING', 'REFUNDING', 'DELIVERED'] }, orderCode: { not: null } },
                include: { items: { include: { product: true } } },
                orderBy: { timestamp: 'desc' },
            });
            if (sale?.orderCode) {
                const { subject, html } = emailCodigoPedido({
                    orderCode: sale.orderCode, buyerName: sale.buyerName, total: Number(sale.total), status: sale.status,
                    items: sale.items.map(i => ({ quantity: i.quantity, size: i.size, product: i.product })),
                });
                await enviarEmail({ to: email.data, subject, html });
            }
        }
        res.json(resposta);
    } catch (err) {
        console.error('Erro ao reenviar código:', err);
        res.json(resposta); // mesma resposta, para não vazar informação
    }
});

const toSafeSale = <T extends { total: Prisma.Decimal; items: { price: Prisma.Decimal }[] }>(sale: T) => ({
    ...sale,
    total: Number(sale.total),
    items: sale.items.map(item => ({ ...item, price: Number(item.price) }))
});

router.get('/pending', requireStaff, async (req, res) => {
    try {
        await expireOldPixOrders();

        const sales = await prisma.sale.findMany({
            where: {
                OR: [
                    { status: { in: ['PAID', 'REFUNDING'] } },
                    { status: 'PENDING', paymentMethod: { not: 'PIX' } }
                ]
            },
            include: { items: { include: { product: true } }, person: true },
            orderBy: { timestamp: 'desc' }
        });

        res.json(sales.map(toSafeSale));
    } catch (err) {
        console.error("Erro ao listar pedidos:", err);
        res.status(500).json({ error: 'Erro ao listar pedidos.' });
    }
});

// Quadro de pedidos: quem pagou, quem não pagou e quem paga no balcão
type OrderGroup = 'PAGO' | 'BALCAO' | 'NAO_PAGO' | 'ENTREGUE' | 'CANCELADO';

function getOrderGroup(sale: { status: string; paymentMethod: string }): OrderGroup {
    if (sale.status === 'PAID' || sale.status === 'REFUNDING') return 'PAGO';
    if (sale.status === 'DELIVERED') return 'ENTREGUE';
    if (sale.status === 'PENDING') return sale.paymentMethod === 'PIX' ? 'NAO_PAGO' : 'BALCAO';
    return sale.status === 'EXPIRED' ? 'NAO_PAGO' : 'CANCELADO';
}

router.get('/board', requireStore, async (req, res) => {
    try {
        await expireOldPixOrders();
        const include = { items: { include: { product: { select: { name: true } } } } };
        const [open, closed] = await Promise.all([
            prisma.sale.findMany({ where: { status: { in: ['PENDING', 'PAID', 'REFUNDING'] } }, include, orderBy: { timestamp: 'desc' } }),
            prisma.sale.findMany({ where: { status: { in: ['DELIVERED', 'EXPIRED', 'CANCELED', 'REFUNDED'] } }, include, orderBy: { timestamp: 'desc' }, take: 300 })
        ]);

        // Pix vencido de quem voltou e comprou de novo não é "não pagou"
        const all = [...open, ...closed];
        const boughtLater = (sale: typeof all[number]) => all.some(other =>
            other.personId && other.personId === sale.personId && other.timestamp > sale.timestamp
            && ['PENDING', 'PAID', 'DELIVERED'].includes(other.status));

        res.json(all
            .filter(sale => sale.status !== 'EXPIRED' || !boughtLater(sale))
            .map(sale => ({ ...toSafeSale(sale), group: getOrderGroup(sale) })));
    } catch (err) {
        console.error('Erro no quadro de pedidos:', err);
        res.status(500).json({ error: 'Erro ao listar pedidos.' });
    }
});

// Onde está cada peça da loja: na prateleira, reservada, paga sem retirar ou entregue
router.get('/stock', requireStore, async (req, res) => {
    try {
        await expireOldPixOrders();
        const products = await prisma.product.findMany({ where: { category: 'LOJA' }, orderBy: { name: 'asc' } });
        const items = await prisma.saleItem.findMany({
            where: { product: { category: 'LOJA' }, sale: { status: { in: ['PENDING', 'PAID', 'REFUNDING', 'DELIVERED'] } } },
            select: { productId: true, size: true, quantity: true, sale: { select: { status: true } } }
        });

        res.json(products.map(p => ({
            id: p.id,
            name: p.name,
            sizes: (['P', 'M', 'G', 'GG'] as const).map(size => {
                const count = (...statuses: string[]) => items
                    .filter(i => i.productId === p.id && i.size === size && statuses.includes(i.sale.status))
                    .reduce((sum, i) => sum + i.quantity, 0);
                return {
                    size,
                    available: p[`stock${size}`],
                    reserved: count('PENDING'),
                    toDeliver: count('PAID', 'REFUNDING'),
                    delivered: count('DELIVERED')
                };
            })
        })));
    } catch (err) {
        console.error('Erro no estoque:', err);
        res.status(500).json({ error: 'Erro ao carregar o estoque.' });
    }
});

const findOrder = async (orderCode: unknown) => {
    const order = orderCode ? await prisma.sale.findFirst({ where: { orderCode: String(orderCode) } }) : null;
    if (!order) throw new OrderError('Pedido não encontrado.');
    return order;
};

// Só muda o status se ele ainda for o esperado: dois cliques (ou duas pessoas) não atropelam o pedido
const moveOrder = async (id: string, from: string, to: string, message: string) => {
    const { count } = await prisma.sale.updateMany({ where: { id, status: from }, data: { status: to } });
    if (count === 0) throw new OrderError(message);
    const sale = await prisma.sale.findUniqueOrThrow({ where: { id } });
    return { ...sale, total: Number(sale.total) };
};

const failOrder = (res: any, err: unknown, message: string) => {
    if (err instanceof OrderError || err instanceof InvalidItemsError) return res.status(400).json({ error: err.message });
    console.error(message, err);
    res.status(500).json({ error: message });
};

// Confere no Mercado Pago e desliga o QR Code, para ninguém pagar duas vezes
async function closeOnlinePix(order: { id: string; externalId: string | null }) {
    if (!order.externalId) return;
    const payment = await mpPayment.get({ id: order.externalId });
    if (payment.status === 'approved') {
        await applyPayment(order.id, payment);
        throw new OrderError('Este Pix já foi pago pelo site. A lista foi atualizada.');
    }
    if (payment.status === 'pending' || payment.status === 'in_process') await mpPayment.cancel({ id: order.externalId });
}

const COUNTER_METHODS = ['DINHEIRO', 'CARTAO', 'PIX'];

// Recebe no balcão: reserva, ou alguém que gerou o Pix no site e não pagou
router.post('/pay', requireStore, async (req, res) => {
    try {
        const { paymentMethod } = req.body;
        if (paymentMethod && !COUNTER_METHODS.includes(paymentMethod)) throw new OrderError('Forma de pagamento inválida.');
        const order = await findOrder(req.body.orderCode);
        if (order.status !== 'PENDING' && order.status !== 'EXPIRED') throw new OrderError('Este pedido não está esperando pagamento.');
        await closeOnlinePix(order);

        const updated = await prisma.$transaction(async (tx) => {
            const { count } = await tx.sale.updateMany({
                where: { id: order.id, status: order.status },
                // Sem externalId: a partir daqui é venda de balcão, e o estorno é em mãos
                data: { status: 'PAID', paymentMethod: paymentMethod || 'DINHEIRO', externalId: null }
            });
            if (count === 0) throw new OrderError('O pedido mudou agora há pouco. Atualize a lista.');
            // O Pix vencido já tinha devolvido a peça ao estoque
            if (order.status === 'EXPIRED') await changeStock(tx, await tx.saleItem.findMany({ where: { saleId: order.id } }), -1);
            return tx.sale.findUniqueOrThrow({ where: { id: order.id } });
        });
        res.json({ ...updated, total: Number(updated.total) });
    } catch (err) { failOrder(res, err, 'Erro ao receber.'); }
});

router.post('/deliver', requireStore, async (req, res) => {
    try {
        const order = await findOrder(req.body.orderCode);
        res.json(await moveOrder(order.id, 'PAID', 'DELIVERED', 'Só dá para entregar pedido pago. Atualize a lista.'));
    } catch (err) { failOrder(res, err, 'Erro ao entregar.'); }
});

// Cancela ou recebe de volta. Se foi pago pelo site, devolve o dinheiro pelo Mercado Pago.
router.post('/reject', requireStore, async (req, res) => {
    try {
        const order = await findOrder(req.body.orderCode);

        if (order.status === 'PENDING') {
            await closeOnlinePix(order);
            if (!await cancelSale(order.id, 'CANCELED', ['PENDING'])) throw new OrderError('O pedido mudou agora há pouco. Atualize a lista.');
        } else if (!await refundSale(order)) {
            throw new OrderError(`Pedido não pode ser cancelado (status: ${order.status}).`);
        }

        const updated = await prisma.sale.findUniqueOrThrow({ where: { id: order.id } });
        res.json({ ...updated, total: Number(updated.total) });
    } catch (err) { failOrder(res, err, 'Erro ao cancelar.'); }
});

router.get('/:code', async (req, res) => {
    try {
        const order = await prisma.sale.findFirst({
            where: { orderCode: req.params.code },
            include: { items: { include: { product: true } } }
        });
        if (!order) return res.status(404).json({ error: "Não encontrado" });
        // Rota pública: não expõe telefone nem os vínculos internos do comprador
        const { buyerPhone, personId, externalId, proofUrl, ...publicOrder } = order;
        res.json({ ...publicOrder, total: Number(order.total) });
    } catch (e) { res.status(500).json({ error: "Erro" }); }
});

router.patch('/:id/deliver', requireStaff, async (req, res) => {
    try {
        res.json({ success: true, sale: await moveOrder(req.params.id, 'PAID', 'DELIVERED', 'Só dá para entregar pedido pago.') });
    } catch (err) { failOrder(res, err, 'Erro ao confirmar entrega.'); }
});

export default router;
