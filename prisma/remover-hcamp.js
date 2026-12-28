// ============================================================================
// REMOVE DO BANCO O QUE SOBROU DO HCAMP (sorteio dos times da gincana)
//
// Ver o que existe:  node prisma/remover-hcamp.js ver      (não altera nada)
// Apagar:            node prisma/remover-hcamp.js apagar   (salva uma cópia antes)
//
// ⚠️ Usa o DATABASE_URL do .env, que aponta para o banco de PRODUÇÃO (Neon).
//
// Mexe só nestas três coisas:
//   1. tabela  hcamp_participants
//   2. tipo    "HcampTeam"  (VERMELHO, AMARELO, AZUL, VERDE)
//   3. linha   HCAMP_REVEAL_AT da tabela global_config
// Produtos, vendas, contagens, pessoas e reuniões não são tocados.
// ============================================================================
require('dotenv').config();
const fs = require('fs');
const path = require('path');
const { Client } = require('pg');

const CHAVE = 'HCAMP_REVEAL_AT';

async function levantar(db) {
    const tabela = (await db.query(`SELECT to_regclass('hcamp_participants') IS NOT NULL AS ok`)).rows[0].ok;
    const tipo = (await db.query(`SELECT to_regtype('"HcampTeam"') IS NOT NULL AS ok`)).rows[0].ok;
    const config = (await db.query('SELECT * FROM global_config WHERE key = $1', [CHAVE])).rows;
    const participantes = tabela ? (await db.query('SELECT * FROM hcamp_participants')).rows : [];
    return { tabela, tipo, config, participantes };
}

function mostrar(r) {
    console.log(`Tabela hcamp_participants : ${r.tabela ? `existe (${r.participantes.length} participantes)` : 'não existe'}`);
    console.log(`Tipo "HcampTeam"          : ${r.tipo ? 'existe' : 'não existe'}`);
    console.log(`Configuração ${CHAVE}: ${r.config.length ? 'existe' : 'não existe'}`);
}

async function main() {
    const modo = process.argv[2];
    if (modo !== 'ver' && modo !== 'apagar') throw new Error('Use: ver | apagar');
    if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL não encontrada. Rode dentro da pasta ibmg-backend.');

    const db = new Client({ connectionString: process.env.DATABASE_URL });
    await db.connect();
    try {
        const antes = await levantar(db);
        mostrar(antes);
        if (modo === 'ver') return;

        if (!antes.tabela && !antes.tipo && !antes.config.length) {
            console.log('✅ O banco já está sem nada do HCAMP.');
            return;
        }

        // Cópia fora da pasta do projeto, para nomes de pessoas não irem parar no GitHub
        const copia = path.resolve(__dirname, '..', '..', `copia-hcamp-${Date.now()}.json`);
        fs.writeFileSync(copia, JSON.stringify(antes, null, 2));
        console.log('💾 Cópia salva em', copia);

        // Transação: ou apaga tudo, ou não apaga nada
        await db.query('BEGIN');
        try {
            await db.query('DROP TABLE IF EXISTS hcamp_participants');
            await db.query('DROP TYPE IF EXISTS "HcampTeam"');
            await db.query('DELETE FROM global_config WHERE key = $1', [CHAVE]);
            await db.query('COMMIT');
        } catch (e) {
            await db.query('ROLLBACK');
            throw e;
        }

        console.log('\nDepois:');
        mostrar(await levantar(db));
        console.log('✅ HCAMP removido do banco.');
    } finally {
        await db.end();
    }
}

main().catch(e => { console.error('❌', e.message); process.exitCode = 1; });
