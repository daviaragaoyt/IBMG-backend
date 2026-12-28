process.env.TZ = 'America/Sao_Paulo';
import 'dotenv/config';
import express, { NextFunction, Request, Response } from 'express';
import cors from 'cors';
import helmet from 'helmet';
import morgan from 'morgan';
import { UPLOAD_DIR } from './lib/upload';
import { requireStaff } from './lib/auth';

// --- IMPORTAÇÃO DOS MÓDULOS ---
import AuthRoutes from './modules/Auth';
import OperationsRoutes from './modules/Operations';
import MeetingsRoutes from './modules/Meetings';
import DashboardRoutes from './modules/Dashboard';
import ProductsRoutes from './modules/Products';
import OrdersRoutes from './modules/Orders';
import PeopleRoutes from './modules/People';
import SalesRoutes from './modules/Sales';

const app = express();
const PORT = process.env.PORT || 3001;

// Na Vercel existe um proxy na frente: sem isto, o limite de tentativas veria todo mundo com o mesmo IP
app.set('trust proxy', 1);

// Rede de segurança: o campo "password" nunca sai em nenhuma resposta JSON
app.set('json replacer', (key: string, value: unknown) => (key === 'password' ? undefined : value));

// --- MIDDLEWARES ---
const allowedOrigins = (process.env.ALLOWED_ORIGINS || 'http://localhost:5173')
  .split(',')
  .map(origin => origin.trim().replace(/\/$/, ''))
  .filter(Boolean);

app.use(cors({ origin: allowedOrigins }));
app.use(helmet({ crossOriginResourcePolicy: false }));
app.use(express.json({ limit: '10mb' }));
app.use(morgan('dev'));

// Pasta de Uploads Pública
app.use('/uploads', express.static(UPLOAD_DIR));

// Rota de Teste Base
app.get('/', (req, res) => {
  res.json({ status: 'API Online 🚀', system: 'Ekklesia v2.0 - Full Features' });
});

// Redirecionamento de segurança para checkpoints (o destino exige staff)
app.get('/checkpoints', (req, res) => res.redirect(307, '/operations/checkpoints'));

// --- ROTAS MISTAS (cada módulo protege o que precisa) ---
app.use('/', AuthRoutes);           // /auth/login, /register, /person/by-email, /staff
app.use('/products', ProductsRoutes); // GET público; POST e DELETE só staff
app.use('/orders', OrdersRoutes);     // checkout e consulta públicos; gestão só staff

// --- SÓ STAFF ---
app.use('/dashboard', requireStaff, DashboardRoutes);
app.use('/operations', requireStaff, OperationsRoutes);
app.use('/meetings', requireStaff, MeetingsRoutes);
app.use('/people', requireStaff, PeopleRoutes);
app.use('/sales', requireStaff, SalesRoutes);

app.use((req, res) => res.status(404).json({ error: 'Rota não encontrada.' }));

// Último da fila: registra o erro no log e devolve só uma mensagem genérica
app.use((err: any, req: Request, res: Response, next: NextFunction) => {
  if (res.headersSent) return next(err);
  const status = err?.status >= 400 && err.status < 500 ? err.status : 500;
  if (status === 500) console.error('Erro não tratado:', err);
  res.status(status).json({ error: status === 500 ? 'Erro interno.' : 'Requisição inválida.' });
});

// Inicialização
app.listen(PORT, () => console.log(`🔥 ECOSSISTEMA ATIVO NA PORTA ${PORT}`));

export default app;
