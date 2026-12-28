// Envio de e-mail pelo Resend (https://resend.com), via API HTTP — sem dependência nova.
//
// ⚠️ CONFIGURAÇÃO (uma vez, no painel da Vercel → Environment Variables):
//   RESEND_API_KEY  — a chave da sua conta Resend (começa com "re_")
//   EMAIL_FROM      — o remetente, ex.: "Conferência Enchei-vos <naoresponda@seudominio.com>"
//                     Para enviar para qualquer pessoa, o domínio precisa ser verificado no Resend.
//
// Sem a RESEND_API_KEY, o sistema continua funcionando normalmente: só não envia o e-mail
// (o código do pedido continua aparecendo na tela e na consulta). Nada quebra.

const FROM = process.env.EMAIL_FROM || 'Conferência Enchei-vos <onboarding@resend.dev>';
const API = process.env.EMAIL_API_URL || 'https://api.resend.com/emails';

interface Email { to: string; subject: string; html: string; }

export async function enviarEmail({ to, subject, html }: Email): Promise<{ enviado: boolean; motivo?: string }> {
    const key = process.env.RESEND_API_KEY;
    if (!key) {
        console.warn('✉️  RESEND_API_KEY não configurada: e-mail não enviado para', to);
        return { enviado: false, motivo: 'sem-chave' };
    }
    try {
        const r = await fetch(API, {
            method: 'POST',
            headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
            body: JSON.stringify({ from: FROM, to, subject, html }),
        });
        if (!r.ok) {
            console.error('✉️  Falha ao enviar e-mail:', r.status, (await r.text()).slice(0, 300));
            return { enviado: false, motivo: `erro-${r.status}` };
        }
        return { enviado: true };
    } catch (err: any) {
        console.error('✉️  Erro ao enviar e-mail:', err?.message);
        return { enviado: false, motivo: 'excecao' };
    }
}

// ----------------------------------------------------------------------------
// Modelo do e-mail com o código de retirada do pedido
// ----------------------------------------------------------------------------

const brl = (v: number) => v.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
const esc = (s: string) => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]!));

interface PedidoEmail {
    orderCode: string;
    buyerName?: string | null;
    total: number;
    status: string;
    items: { quantity: number; size?: string | null; product?: { name: string } | null }[];
}

export function emailCodigoPedido(pedido: PedidoEmail): { subject: string; html: string } {
    const pago = pedido.status === 'PAID' || pedido.status === 'DELIVERED';
    const itens = pedido.items.map(i =>
        `<tr><td style="padding:4px 0;color:#3B1218">${i.quantity}x ${esc(i.product?.name || 'Produto')}${i.size ? ` · ${esc(i.size)}` : ''}</td></tr>`
    ).join('');

    const html = `<!doctype html><html lang="pt-BR"><body style="margin:0;background:#FBF5EF;font-family:Arial,Helvetica,sans-serif">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#FBF5EF;padding:24px 12px">
    <tr><td align="center">
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:480px;background:#ffffff;border-radius:20px;overflow:hidden;border:1px solid #EADFD6">
        <tr><td style="background:#7B1E2B;padding:28px 24px;text-align:center">
          <p style="margin:0;color:#F8DDB0;font-size:12px;letter-spacing:3px;text-transform:uppercase">Conferência HG 2027</p>
          <p style="margin:6px 0 0;color:#ffffff;font-size:26px;font-weight:bold">Enchei-vos</p>
        </td></tr>
        <tr><td style="padding:28px 24px;color:#3B1218">
          <p style="margin:0 0 4px;font-size:16px">Olá${pedido.buyerName ? ', ' + esc(pedido.buyerName.split(' ')[0]) : ''}!</p>
          <p style="margin:0 0 20px;font-size:14px;color:#6b5055">
            ${pago ? 'Pagamento confirmado. Mostre o código abaixo no balcão para retirar seus produtos.' : 'Guarde o código abaixo para retirar seus produtos no balcão.'}
          </p>
          <div style="text-align:center;margin:0 0 20px">
            <p style="margin:0 0 6px;font-size:11px;letter-spacing:2px;text-transform:uppercase;color:#a07">Código de retirada</p>
            <p style="margin:0;font-size:36px;font-weight:bold;letter-spacing:6px;color:#7B1E2B;font-family:monospace">#${esc(pedido.orderCode)}</p>
          </div>
          <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-top:1px solid #EADFD6;padding-top:12px">
            ${itens}
            <tr><td style="padding:10px 0 0;border-top:1px solid #EADFD6;font-weight:bold;color:#3B1218">Total: ${brl(pedido.total)}</td></tr>
          </table>
        </td></tr>
        <tr><td style="padding:16px 24px;background:#FBF5EF;text-align:center;color:#9a8;font-size:12px">
          Conferência HG · Enchei-vos — IBMG<br>Este é um e-mail automático sobre o seu pedido.
        </td></tr>
      </table>
    </td></tr>
  </table>
</body></html>`;

    return { subject: `Seu código de retirada — Pedido #${pedido.orderCode}`, html };
}
