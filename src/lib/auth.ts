import { Request, Response, NextFunction } from 'express';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { prisma } from './prisma';

const BCRYPT_ROUNDS = 12;
const TOKEN_EXPIRATION = '12h';
const MIN_SECRET_LENGTH = 32;

// O bcrypt só usa os primeiros 72 bytes, por isso o limite de cima
export const MIN_PASSWORD_LENGTH = 8;
export const MAX_PASSWORD_LENGTH = 72;

// Sem segredo (ou com um curto demais) o servidor recusa logins em vez de usar um valor padrão
function getSecret() {
    const secret = process.env.JWT_SECRET;
    if (!secret || secret.length < MIN_SECRET_LENGTH) {
        throw new Error(`JWT_SECRET não configurada (mínimo de ${MIN_SECRET_LENGTH} caracteres).`);
    }
    return secret;
}

// ----------------------------------------------------------------------------
// SENHA
// ----------------------------------------------------------------------------

export const hashPassword = (password: string) => bcrypt.hash(password, BCRYPT_ROUNDS);

// Comparar com um hash qualquer quando a pessoa não existe (ou não tem senha) faz o
// login demorar o mesmo tempo, e assim não dá para descobrir quais e-mails são de staff.
const DUMMY_HASH = bcrypt.hashSync('senha-que-ninguem-usa', BCRYPT_ROUNDS);

export async function verifyPassword(password: string, hash: string | null | undefined) {
    const matches = await bcrypt.compare(password, hash || DUMMY_HASH);
    return Boolean(hash) && matches;
}

// ----------------------------------------------------------------------------
// TOKEN (JWT)
// ----------------------------------------------------------------------------

export function signToken(person: { id: string; role: string }) {
    return jwt.sign({ role: person.role }, getSecret(), {
        subject: person.id,
        expiresIn: TOKEN_EXPIRATION,
        algorithm: 'HS256'
    });
}

// Devolve o id que está no token, ou null se ele for inválido ou tiver expirado
function readToken(req: Request): string | null {
    const [scheme, token] = (req.headers.authorization || '').split(' ');
    if (scheme !== 'Bearer' || !token) return null;

    const secret = getSecret();
    try {
        const payload = jwt.verify(token, secret, { algorithms: ['HS256'] });
        return typeof payload === 'object' && payload.sub ? payload.sub : null;
    } catch {
        return null;
    }
}

const staffSelect = { id: true, name: true, email: true, role: true, department: true } as const;

/** Devolve o staff logado, ou null se o token não valer. Não bloqueia a requisição. */
export async function getStaff(req: Request) {
    const id = readToken(req);
    if (!id) return null;

    // Confere no banco: quem deixou de ser staff perde o acesso mesmo com token válido
    const person = await prisma.person.findUnique({ where: { id }, select: staffSelect });
    return person?.role === 'STAFF' ? person : null;
}

/** Bloqueia a rota para quem não é staff. */
export async function requireStaff(req: Request, res: Response, next: NextFunction) {
    try {
        const staff = await getStaff(req);
        if (!staff) return res.status(401).json({ error: 'Faça login como staff.' });

        (req as any).staffUser = staff;
        next();
    } catch (e) {
        console.error('Erro em requireStaff:', e);
        res.status(500).json({ error: 'Erro interno.' });
    }
}

/** Remove o hash da senha antes de devolver uma pessoa. */
export function withoutPassword<T extends object>(person: T): Omit<T, 'password'> {
    const { password: _password, ...rest } = person as T & { password?: unknown };
    return rest as Omit<T, 'password'>;
}
