import { Prisma } from '@prisma/client';
import { z } from 'zod';
import { prisma } from './prisma';

const SIZES = ['P', 'M', 'G', 'GG'] as const;

// O preço que vier no pedido é ignorado de propósito: vale sempre o do banco
const ItemsSchema = z.array(z.object({
    productId: z.string().min(1),
    quantity: z.coerce.number().int().min(1).max(100),
    size: z.enum([...SIZES, 'UN']).nullish().or(z.literal(''))
})).min(1);

export type SaleItemData = { productId: string; quantity: number; price: number; size: string | null };

/** Erro causado pelos dados do pedido (vira resposta 400). */
export class InvalidItemsError extends Error { }

/** Confere os itens e busca o preço de cada um no banco. */
export async function loadSaleItems(rawItems: unknown) {
    let input = rawItems;
    if (typeof input === 'string') {
        try { input = JSON.parse(input); } catch { throw new InvalidItemsError('Itens inválidos.'); }
    }

    const parsed = ItemsSchema.safeParse(input);
    if (!parsed.success) throw new InvalidItemsError('Carrinho vazio ou com itens inválidos.');

    const products = await prisma.product.findMany({
        where: { id: { in: parsed.data.map(i => i.productId) } }
    });

    let total = new Prisma.Decimal(0);
    const items: SaleItemData[] = parsed.data.map(i => {
        const product = products.find(p => p.id === i.productId);
        if (!product) throw new InvalidItemsError('Produto não encontrado.');

        if (product.category === 'LOJA' && !i.size) throw new InvalidItemsError(`Escolha o tamanho de ${product.name}.`);

        total = total.add(product.price.mul(i.quantity));
        return {
            productId: product.id,
            quantity: i.quantity,
            price: Number(product.price),
            size: i.size && i.size !== 'UN' ? i.size : null // "UN" = sem tamanho
        };
    });

    return { items, total: Number(total) };
}

/** direction = -1 tira do estoque (venda), +1 devolve (cancelamento/expiração). */
export async function changeStock(
    tx: Prisma.TransactionClient,
    items: { productId: string; quantity: number; size: string | null }[],
    direction: 1 | -1
) {
    for (const i of items) {
        if (!i.size || !(SIZES as readonly string[]).includes(i.size)) continue; // só estes têm estoque controlado
        const field = `stock${i.size}` as 'stockP' | 'stockM' | 'stockG' | 'stockGG';
        if (direction === 1) {
            await tx.product.update({ where: { id: i.productId }, data: { [field]: { increment: i.quantity } } });
            continue;
        }

        // Só baixa se ainda houver quantidade suficiente: duas pessoas não levam a última peça
        const { count } = await tx.product.updateMany({
            where: { id: i.productId, [field]: { gte: i.quantity } },
            data: { [field]: { decrement: i.quantity } }
        });
        if (count === 0) throw new InvalidItemsError(`Tamanho ${i.size} sem estoque suficiente.`);
    }
}
