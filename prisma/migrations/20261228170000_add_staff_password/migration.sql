-- Hash da senha (bcrypt). Só é preenchido para pessoas com role STAFF.
ALTER TABLE "people" ADD COLUMN IF NOT EXISTS "password" TEXT;
