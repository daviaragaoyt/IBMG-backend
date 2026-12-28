// ============================================================================
// PRODUTO DE TESTE (R$ 0,01) PARA TESTAR O PIX DO MERCADO PAGO
//
// Criar:  npx ts-node prisma/produto-teste.ts criar
// Apagar: npx ts-node prisma/produto-teste.ts apagar
//
// ⚠️ O .env aponta para o banco de PRODUÇÃO (Neon). O produto aparece na loja
// real enquanto existir, então apague depois do teste.
// ============================================================================
import { PrismaClient } from '@prisma/client';

const prisma = new PrismaClient();
const NOME = 'TESTE Pagamento Pix (apagar)';

async function criar() {
    const existente = await prisma.product.findFirst({ where: { name: NOME } });
    if (existente) {
        console.log('ℹ️  O produto de teste já existe:', existente.id);
        return;
    }

    const produto = await prisma.product.create({
        data: {
            name: NOME,
            description: 'Produto só para testar o pagamento. Não comprar.',
            price: 0.01,
            category: 'LOJA',
            stockP: 5, // só o tamanho P tem estoque
            imageUrl: 'camisa-branca.jpeg',
            images: ['camisa-branca.jpeg'],
        },
    });
    console.log('✅ Produto de teste criado:', produto.id);
}

async function apagar() {
    const produto = await prisma.product.findFirst({ where: { name: NOME } });
    if (!produto) {
        console.log('ℹ️  Nenhum produto de teste encontrado.');
        return;
    }

    // As vendas de teste também saem do banco, para não sujar o dashboard.
    // (SaleItem tem onDelete: Cascade, então apagar a venda apaga os itens.)
    const vendas = await prisma.sale.findMany({
        where: { items: { some: { productId: produto.id } } },
        select: { id: true, orderCode: true },
    });
    await prisma.sale.deleteMany({ where: { id: { in: vendas.map(v => v.id) } } });
    await prisma.product.delete({ where: { id: produto.id } });

    console.log(`🗑️  Produto de teste apagado (e ${vendas.length} venda(s) de teste: ${vendas.map(v => v.orderCode).join(', ') || '-'}).`);
}

const modo = process.argv[2];
(modo === 'criar' ? criar() : modo === 'apagar' ? apagar() : Promise.reject(new Error('Use: criar | apagar')))
    .catch(e => { console.error('❌', e.message); process.exitCode = 1; })
    .finally(() => prisma.$disconnect());
