// ============================================================================
// PREPARA O LOGIN COM SENHA (pode rodar mais de uma vez)
//
//   node prisma/preparar-login.js
//
//   1. cria o JWT_SECRET no .env, se ainda não existir
//   2. cria a coluna "password" na tabela people, se ainda não existir
//   3. cria (ou atualiza) um staff, perguntando a senha sem mostrá-la
//
// ⚠️ O .env aponta para o banco de PRODUÇÃO.
// ============================================================================
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const readline = require('readline');
const { Client } = require('pg');
const bcrypt = require('bcryptjs');

const ENV_FILE = path.resolve(__dirname, '..', '.env');
require('dotenv').config({ path: ENV_FILE, quiet: true });

const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
let hiddenPrompt = ''; // enquanto tem texto, só a pergunta aparece, nunca o que foi digitado
const write = rl._writeToOutput.bind(rl);
rl._writeToOutput = text => {
    if (!hiddenPrompt) write(text);
    else if (text.startsWith(hiddenPrompt)) write(hiddenPrompt);
};
rl.on('SIGINT', () => { console.log('\nCancelado.'); process.exit(1); });

const ask = question => new Promise(resolve => rl.question(question, resolve));
async function askHidden(question) {
    hiddenPrompt = question;
    const answer = await ask(question);
    hiddenPrompt = '';
    process.stdout.write('\n');
    return answer;
}

async function askPassword() {
    for (;;) {
        const password = await askHidden('Senha (não aparece enquanto digita): ');
        if (password.length < 8 || Buffer.byteLength(password) > 72) { console.log('  Use de 8 a 72 caracteres.'); continue; }
        if (await askHidden('Repita a senha: ') !== password) { console.log('  As senhas não são iguais.'); continue; }
        return password;
    }
}

function ensureJwtSecret() {
    const env = fs.readFileSync(ENV_FILE, 'utf8');
    if ((process.env.JWT_SECRET || '').length >= 32) return console.log('✅ JWT_SECRET já existe no .env');
    if (/^\s*JWT_SECRET\s*=/m.test(env)) throw new Error('O JWT_SECRET do .env tem menos de 32 caracteres. Apague essa linha e rode de novo.');
    const newline = env === '' || env.endsWith('\n') ? '' : '\n';
    fs.appendFileSync(ENV_FILE, `${newline}JWT_SECRET=${crypto.randomBytes(48).toString('hex')}\n`);
    console.log('✅ JWT_SECRET criado no .env');
}

async function main() {
    if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL não encontrada no .env.');
    ensureJwtSecret();

    const db = new Client({ connectionString: process.env.DATABASE_URL });
    await db.connect();
    try {
        await db.query('ALTER TABLE "people" ADD COLUMN IF NOT EXISTS "password" TEXT');
        console.log('✅ Coluna da senha pronta no banco\n');

        const email = (await ask('E-mail do staff [staff@ibmg.com]: ')).trim() || 'staff@ibmg.com';
        const name = (await ask('Nome [Staff davi]: ')).trim() || 'Staff davi';
        const hash = await bcrypt.hash(await askPassword(), 12);

        const found = await db.query('SELECT id FROM people WHERE lower(email) = lower($1)', [email]);
        if (found.rows.length) {
            await db.query(`UPDATE people SET name = $1, password = $2, role = 'STAFF', "updatedAt" = now() WHERE id = $3`,
                [name, hash, found.rows[0].id]);
            console.log(`✅ Staff atualizado: ${email}`);
        } else {
            await db.query(`INSERT INTO people (id, name, email, password, role, type, "updatedAt") VALUES ($1, $2, $3, $4, 'STAFF', 'MEMBER', now())`,
                [crypto.randomUUID(), name, email, hash]);
            console.log(`✅ Staff criado: ${email}`);
        }
        console.log('\nPronto. Agora rode: npm run dev');
    } finally {
        await db.end();
    }
}

main()
    .catch(e => { console.error('❌', e.message); process.exitCode = 1; })
    .finally(() => rl.close());
