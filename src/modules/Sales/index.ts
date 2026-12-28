import { Router } from 'express';
import { prisma } from '../../lib/prisma';
import { z } from 'zod';
import { PersonType } from '@prisma/client';
import { changeStock, loadSaleItems, InvalidItemsError } from '../../lib/saleItems';

const router = Router();

const SaleSchema = z.object({
    checkpointId: z.string().min(1),
    paymentMethod: z.string(),
    buyerType: z.enum(['MEMBER', 'VISITOR']).default('VISITOR'),
    buyerGender: z.enum(['M', 'F']).default('M'),
    items: z.unknown() // conferidos em loadSaleItems (preço vem do banco)
});

// POST /sales — o index.ts já exige staff neste módulo inteiro
router.post('/', async (req, res) => {
    try {
        const data = SaleSchema.parse(req.body);
        const { items, total } = await loadSaleItems(data.items);

        const sale = await prisma.$transaction(async (tx) => {
            await changeStock(tx, items, -1);
            return tx.sale.create({
                data: {
                    orderCode: Math.random().toString(36).substring(2, 8).toUpperCase(),
                    status: 'PAID', // venda de balcão: já foi paga na hora
                    checkpointId: data.checkpointId,
                    paymentMethod: data.paymentMethod,
                    total: total,
                    buyerType: data.buyerType as PersonType,
                    buyerGender: data.buyerGender,
                    items: { create: items }
                }
            });
        });
        res.json({ success: true, sale });
    } catch (e) {
        if (e instanceof InvalidItemsError) return res.status(400).json({ error: e.message });
        res.status(500).json({ error: "Erro venda" });
    }
});

export default router;