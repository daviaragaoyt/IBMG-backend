// ============================================================================
// CRIA (OU ATUALIZA) O PRIMEIRO STAFF COM SENHA
//
// PowerShell:
//   $env:STAFF_EMAIL="..."; $env:STAFF_PASSWORD="..."; $env:STAFF_NAME="..."
//   npx ts-node prisma/seed-staff.ts
//
// ⚠️ O .env aponta para o banco de PRODUÇÃO.
// ============================================================================
import 'dotenv/config';
import { PersonType, Role } from '@prisma/client';
import { prisma } from '../src/lib/prisma';
import { hashPassword, MIN_PASSWORD_LENGTH, MAX_PASSWORD_LENGTH } from '../src/lib/auth';

async function main() {
    const email = process.env.STAFF_EMAIL?.trim();
    const password = process.env.STAFF_PASSWORD;
    const name = process.env.STAFF_NAME?.trim();

    if (!email || !password || !name) throw new Error('Defina STAFF_EMAIL, STAFF_PASSWORD e STAFF_NAME.');
    if (password.length < MIN_PASSWORD_LENGTH || Buffer.byteLength(password) > MAX_PASSWORD_LENGTH) {
        throw new Error(`A senha precisa ter de ${MIN_PASSWORD_LENGTH} a ${MAX_PASSWORD_LENGTH} caracteres.`);
    }

    const hash = await hashPassword(password);
    const existing = await prisma.person.findFirst({ where: { email: { equals: email, mode: 'insensitive' } } });

    if (existing) {
        await prisma.person.update({ where: { id: existing.id }, data: { name, password: hash, role: Role.STAFF } });
        console.log(`✅ Staff atualizado: ${email}`);
    } else {
        await prisma.person.create({ data: { name, email, password: hash, role: Role.STAFF, type: PersonType.MEMBER } });
        console.log(`✅ Staff criado: ${email}`);
    }
}

main()
    .catch(e => { console.error('❌', e.message); process.exitCode = 1; })
    .finally(() => prisma.$disconnect());
