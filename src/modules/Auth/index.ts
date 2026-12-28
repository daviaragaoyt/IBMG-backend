import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import { z } from 'zod';
import { PersonType, Prisma, Role } from '@prisma/client';
import { prisma } from '../../lib/prisma';
import {
    hashPassword, verifyPassword, signToken, requireStaff, withoutPassword,
    MIN_PASSWORD_LENGTH, MAX_PASSWORD_LENGTH
} from '../../lib/auth';

const router = Router();

const isDuplicate = (e: unknown) => e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002';

const findByEmail = (email: string) =>
    prisma.person.findFirst({ where: { email: { equals: email.trim(), mode: 'insensitive' } } });

// ============================================================================
// LIMITE DE TENTATIVAS (por IP)
// ============================================================================

const loginLimiter = rateLimit({
    windowMs: 15 * 60_000,
    limit: 10,
    skipSuccessfulRequests: true, // só conta as tentativas que falharam
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Muitas tentativas. Aguarde alguns minutos.' }
});

// Mais folgado: na igreja, muita gente se cadastra pelo mesmo Wi-Fi (mesmo IP)
const registerLimiter = rateLimit({
    windowMs: 15 * 60_000,
    limit: 100,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Muitos cadastros seguidos. Aguarde alguns minutos.' }
});

// ============================================================================
// SCHEMAS
// ============================================================================

const LoginSchema = z.object({ email: z.string().min(1), password: z.string().min(1) });

const PasswordSchema = z.string()
    .min(MIN_PASSWORD_LENGTH, `A senha precisa de pelo menos ${MIN_PASSWORD_LENGTH} caracteres.`)
    .refine(p => Buffer.byteLength(p) <= MAX_PASSWORD_LENGTH, 'Senha longa demais.');

// Campos fora desta lista (isStaff, role, department...) são descartados
const RegisterSchema = z.object({
    name: z.string().min(3),
    email: z.string().email().optional().or(z.literal('')),
    phone: z.string().optional().nullable(),
    type: z.enum(['MEMBER', 'VISITOR']).default('VISITOR'),
    church: z.string().optional(),
    gender: z.string().optional(),
    age: z.union([z.string(), z.number()]).optional()
});

const StaffSchema = z.object({
    name: z.string().min(3),
    email: z.string().trim().email(),
    password: PasswordSchema,
    department: z.string().optional()
});

const SetPasswordSchema = z.object({ email: z.string().trim().email(), password: PasswordSchema });

// ============================================================================
// PÚBLICAS
// ============================================================================

router.post('/auth/login', loginLimiter, async (req, res) => {
    try {
        const parsed = LoginSchema.safeParse(req.body);
        if (!parsed.success) return res.status(400).json({ error: 'Informe e-mail e senha.' });

        const { email, password } = parsed.data;
        const person = await prisma.person.findFirst({
            where: { email: { equals: email.trim(), mode: 'insensitive' }, role: 'STAFF' }
        });

        // Mesma resposta para e-mail inexistente, sem senha cadastrada ou senha errada
        const valid = await verifyPassword(password, person?.password);
        if (!person || !valid) return res.status(401).json({ error: 'E-mail ou senha inválidos.' });

        res.json({ ...withoutPassword(person), token: signToken(person) });
    } catch (e) {
        console.error('Erro no login:', e);
        res.status(500).json({ error: 'Erro interno.' });
    }
});

// Todo cadastro público nasce como PARTICIPANT
router.post('/register', registerLimiter, async (req, res) => {
    try {
        const d = RegisterSchema.parse(req.body);
        const person = await prisma.person.create({
            data: {
                ...d,
                email: d.email || null, // '' repetido bateria no e-mail único
                age: Number(d.age) || null,
                type: d.type as PersonType,
                role: Role.PARTICIPANT
            }
        });
        res.json(withoutPassword(person));
    } catch (e) {
        console.error('Erro no cadastro:', e);
        res.status(400).json({ error: 'Erro nos dados de registro' });
    }
});

// ============================================================================
// SÓ STAFF
// ============================================================================

router.get('/person/by-email', requireStaff, async (req, res) => {
    try {
        const person = await findByEmail(String(req.query.email || ''));
        if (!person) return res.status(404).json({ error: 'Não encontrado.' });
        res.json(withoutPassword(person));
    } catch (e) {
        console.error('Erro em by-email:', e);
        res.status(500).json({ error: 'Erro interno.' });
    }
});

// Cria um novo staff já com senha
router.post('/staff', requireStaff, async (req, res) => {
    try {
        const parsed = StaffSchema.safeParse(req.body);
        if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0].message });

        const { name, email, password, department } = parsed.data;
        if (await findByEmail(email)) return res.status(409).json({ error: 'Já existe uma pessoa com este e-mail.' });

        const person = await prisma.person.create({
            data: {
                name, email, department,
                password: await hashPassword(password),
                type: PersonType.MEMBER,
                role: Role.STAFF
            }
        });
        res.status(201).json(withoutPassword(person));
    } catch (e) {
        if (isDuplicate(e)) return res.status(409).json({ error: 'Já existe uma pessoa com este e-mail.' });
        console.error('Erro ao criar staff:', e);
        res.status(500).json({ error: 'Erro ao criar staff.' });
    }
});

// Define ou troca a senha de um staff que já existe
router.post('/staff/set-password', requireStaff, async (req, res) => {
    try {
        const parsed = SetPasswordSchema.safeParse(req.body);
        if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0].message });

        const person = await findByEmail(parsed.data.email);
        if (!person || person.role !== 'STAFF') return res.status(404).json({ error: 'Staff não encontrado.' });

        await prisma.person.update({
            where: { id: person.id },
            data: { password: await hashPassword(parsed.data.password) }
        });
        res.json({ success: true });
    } catch (e) {
        console.error('Erro ao definir senha:', e);
        res.status(500).json({ error: 'Erro ao definir senha.' });
    }
});

export default router;
