// ============================================================================
// LIMPA O BANCO, mantendo o SEU acesso, os produtos, os pontos de contagem
// e uma conta de staff para cada ponto (cria a que faltar)
//
//   node prisma/limpar-banco.js ver                  só mostra, não muda nada
//   node prisma/limpar-banco.js apagar               salva uma cópia, confirma e apaga
//   node prisma/limpar-banco.js restaurar <arquivo>  devolve o que estava na cópia
//
// ⚠️ O .env aponta para o banco de PRODUÇÃO.
// A cópia tem dados pessoais: fica fora dos repositórios e não deve ser enviada a ninguém.
// ============================================================================
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const readline = require('readline');
const { Client } = require('pg');
const bcrypt = require('bcryptjs');
require('dotenv').config({ path: path.resolve(__dirname, '..', '.env'), quiet: true });

// Ordem de apagar (quem depende vem antes). Para restaurar é a ordem contrária.
const TABLES = [
    ['sale_items', 'Itens de vendas'],
    ['sales', 'Vendas e pedidos'],
    ['movements', 'Entradas de pessoas'],
    ['manual_entries', 'Contagens'],
    ['meetings', 'Reuniões'],
    ['global_config', 'Contador de reuniões'],
    ['people', 'Pessoas'],
];
// Entram na cópia de segurança, mas nunca são apagados
const KEPT = ['checkpoints', 'products'];

// Departamento (define a tela que a conta abre) pelo nome do ponto de contagem.
// Precisa combinar com src/pages/eventos/EkklesiaStaff.tsx, no ibmg-web.
const DEPARTMENTS = [
    ['RECEPTION', /RECEP|ENTRADA/, 'recepcao'],
    ['EVANGELISM', /KOMBI|EVANGELISMO/, 'evangelismo'],
    ['MARTIRES', /MARTIRES/, 'martires'],
    ['PROPHETIC', /PROFETIC/, 'profetico'],
    ['PRAYER', /ORACAO/, 'oracao'],
    ['STORE', /STORE|LIVRARIA|LOJA/, 'loja'],
    ['KIDS', /KIDS/, 'kids'],
];
const BACKUP_DIR = path.resolve(__dirname, '..', '..', 'copias-do-banco');

const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
const ask = question => new Promise(resolve => {
    rl.once('close', () => resolve('')); // Ctrl+C ou entrada encerrada = não confirmou
    rl.question(question, resolve);
});
const count = async (db, table) => Number((await db.query(`SELECT count(*) FROM "${table}"`)).rows[0].count);

// Senha fácil de ditar: sem letras e números que se confundem
function newPassword() {
    const letters = 'abcdefghjkmnpqrstuvwxyz23456789';
    const part = () => Array.from({ length: 4 }, () => letters[crypto.randomInt(letters.length)]).join('');
    return `${part()}-${part()}-${part()}`;
}

// Para cada ponto: a conta que já existe (de preferência com senha) ou uma nova
async function planAccounts(db, myId) {
    const points = (await db.query('SELECT name FROM checkpoints ORDER BY name')).rows;
    const staff = (await db.query(`SELECT id, name, email, upper(department) AS department, password IS NOT NULL AS ok
        FROM people WHERE role = 'STAFF' AND email IS NOT NULL AND id <> $1
        ORDER BY (password IS NOT NULL) DESC, "createdAt", id`, [myId])).rows;
    const emails = new Set((await db.query('SELECT lower(email) AS email FROM people WHERE email IS NOT NULL')).rows.map(p => p.email));

    const accounts = [], skipped = [], used = new Set();
    for (const { name } of points) {
        const plain = name.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toUpperCase();
        const dept = DEPARTMENTS.find(([, pattern]) => pattern.test(plain));
        if (!dept) { skipped.push(`${name} (o site não tem tela para ele)`); continue; }
        const [department, , slug] = dept;
        if (used.has(department)) { skipped.push(`${name} (usa a mesma tela de outro ponto)`); continue; }
        used.add(department);

        const existing = staff.find(s => s.department === department);
        let email = `${slug}@ibmg.com`;
        for (let n = 2; !existing && emails.has(email); n++) email = `${slug}${n}@ibmg.com`;
        accounts.push(existing
            ? { point: name, department, ...existing, isNew: false }
            : { point: name, department, id: crypto.randomUUID(), name, email, ok: false, isNew: true });
    }
    return { accounts, skipped };
}

async function askYesNo(question) {
    const answer = (await ask(`${question} (sim/nao): `)).trim().toLowerCase();
    if (!['sim', 'nao', 'não'].includes(answer)) throw new Error('Responda sim ou nao. Nada foi apagado.');
    return answer === 'sim';
}

async function show(db) {
    console.log(`\nBanco: ${new URL(process.env.DATABASE_URL).hostname}\n\nSERÁ APAGADO`);
    for (const [table, label] of TABLES) console.log(`  ${label.padEnd(26)}${await count(db, table)}`);

    const points = await db.query('SELECT name FROM checkpoints ORDER BY name');
    console.log(`\nSERÁ MANTIDO\n  Pontos de contagem (${points.rows.length}):`);
    points.rows.forEach(p => console.log(`    - ${p.name}`));

    console.log(`  Produtos: ${await count(db, 'products')}`);
    const meetings = await db.query(`SELECT value FROM global_config WHERE key = 'MEETING_COUNT'`);
    console.log(`  Contador de reuniões, se você quiser: está em ${meetings.rows[0]?.value ?? 0}`);
    const staff = await db.query(`SELECT name, email, department, password IS NOT NULL AS ok FROM people WHERE role = 'STAFF' ORDER BY name`);
    console.log('  Contas de staff: a sua e uma para cada ponto (as que faltarem são criadas). Hoje existem:');
    staff.rows.forEach(s => console.log(`    - ${s.name} <${s.email}> ${s.department || 'sem departamento'}${s.ok ? '' : ' (sem senha)'}`));

    const known = [...TABLES.map(t => t[0]), ...KEPT, '_prisma_migrations'];
    const others = await db.query(`SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename <> ALL($1) ORDER BY 1`, [known]);
    if (others.rows.length) console.log(`\nTabelas que este script não toca: ${others.rows.map(t => t.tablename).join(', ')}`);
    console.log('');
}

async function erase(db) {
    await show(db);
    const email = (await ask('Qual é o SEU e-mail de acesso? [staff@ibmg.com]: ')).trim() || 'staff@ibmg.com';
    const found = await db.query(`SELECT id, name, email FROM people WHERE lower(email) = lower($1) AND role = 'STAFF' AND password IS NOT NULL`, [email]);
    if (found.rows.length !== 1) throw new Error(`Não achei um staff com senha usando ${email}. Nada foi apagado.`);
    const me = found.rows[0];

    const resetMeetings = await askYesNo('Voltar o contador de reuniões da Recepção para zero?');
    const targets = TABLES.filter(([table]) => table !== 'global_config' || resetMeetings);

    const { accounts, skipped } = await planAccounts(db, me.id);
    console.log(`\nCONTAS QUE FICAM\n  Você: ${me.name} <${me.email}>`);
    accounts.forEach(a => console.log(`  ${a.point}: ${a.name} <${a.email}> - ${a.isNew ? 'conta nova' : a.ok ? 'já existe, mesma senha' : 'já existe, ganha senha'}`));
    skipped.forEach(s => console.log(`  Sem conta própria: ${s}`));
    console.log('\nFicam também os produtos e os pontos de contagem. O resto será apagado.');
    // Antes da transação, para não segurar o banco enquanto calcula
    for (const a of accounts.filter(a => !a.ok)) { a.password = newPassword(); a.hash = await bcrypt.hash(a.password, 12); }
    if ((await ask('Para confirmar, digite LIMPAR TUDO: ')).trim() !== 'LIMPAR TUDO') return console.log('Cancelado. Nada foi apagado.');

    await db.query('BEGIN');
    try {
        // Ninguém grava enquanto a cópia é feita: tudo o que for apagado está na cópia
        await db.query(`LOCK TABLE ${[...TABLES.map(t => t[0]), ...KEPT].map(t => `"${t}"`).join(', ')} IN EXCLUSIVE MODE`);

        const tables = {};
        for (const table of [...KEPT, ...TABLES.map(t => t[0])]) {
            // Texto, para não perder precisão de datas e valores
            tables[table] = (await db.query(`SELECT coalesce(json_agg(t), '[]')::text AS rows FROM "${table}" t`)).rows[0].rows;
        }
        fs.mkdirSync(BACKUP_DIR, { recursive: true });
        const file = path.join(BACKUP_DIR, `banco-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
        fs.writeFileSync(file, JSON.stringify(tables), { flag: 'wx' });
        console.log(`\n💾 Cópia salva em ${file}`);

        for (const [table, label] of targets) {
            const result = table === 'people'
                ? await db.query('DELETE FROM people WHERE id <> ALL($1)', [[me.id, ...accounts.map(a => a.id)]])
                : await db.query(`DELETE FROM "${table}"`);
            console.log(`  ${label}: ${result.rowCount} apagados`);
        }
        for (const a of accounts.filter(a => a.password)) {
            if (a.isNew) {
                await db.query(`INSERT INTO people (id, name, email, password, department, role, type, "updatedAt") VALUES ($1, $2, $3, $4, $5, 'STAFF', 'MEMBER', now())`,
                    [a.id, a.name, a.email, a.hash, a.department]);
            } else {
                await db.query(`UPDATE people SET password = $1, "updatedAt" = now() WHERE id = $2`, [a.hash, a.id]);
            }
        }
        const left = await count(db, 'people');
        if (left !== accounts.length + 1) throw new Error(`Sobrariam ${left} contas, e o esperado era ${accounts.length + 1}.`);
        await db.query('COMMIT');
    } catch (e) {
        await db.query('ROLLBACK').catch(() => {});
        throw new Error(`${e.message}\n   Nada foi apagado: o banco continua como estava.`);
    }
    console.log('\n✅ Pronto.');
    const created = accounts.filter(a => a.password);
    if (created.length) {
        console.log('\n🔑 ANOTE AS SENHAS AGORA: elas não ficam salvas e não aparecem de novo.');
        created.forEach(a => console.log(`  ${a.point}\n    e-mail: ${a.email}\n    senha:  ${a.password}`));
    }
}

async function restore(db, file) {
    if (!file) throw new Error('Diga qual arquivo: node prisma/limpar-banco.js restaurar <arquivo>');
    const tables = JSON.parse(fs.readFileSync(file, 'utf8'));
    if ((await ask('Devolver os dados desta cópia ao banco? Digite RESTAURAR: ')).trim() !== 'RESTAURAR') return console.log('Cancelado.');
    await db.query('BEGIN');
    try {
        for (const table of [...KEPT, ...TABLES.map(t => t[0]).reverse()]) {
            // O que já existe no banco fica como está
            const result = await db.query(`INSERT INTO "${table}" SELECT * FROM json_populate_recordset(null::"${table}", $1::json) ON CONFLICT DO NOTHING`, [tables[table]]);
            console.log(`  ${table}: ${result.rowCount} devolvidos`);
        }
        await db.query('COMMIT');
    } catch (e) {
        await db.query('ROLLBACK').catch(() => {});
        throw e;
    }
    console.log('✅ Dados devolvidos.');
}

async function main() {
    const [command, file] = process.argv.slice(2);
    if (!['ver', 'apagar', 'restaurar'].includes(command)) throw new Error('Use: ver, apagar ou restaurar <arquivo>');
    if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL não encontrada no .env.');
    const db = new Client({ connectionString: process.env.DATABASE_URL });
    await db.connect();
    try {
        if (command === 'ver') await show(db);
        if (command === 'apagar') await erase(db);
        if (command === 'restaurar') await restore(db, file);
    } finally {
        await db.end();
    }
}

main()
    .catch(e => { console.error('❌', e.message); process.exitCode = 1; })
    .finally(() => rl.close());
