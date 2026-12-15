-- AlterEnum
ALTER TYPE "TranslationProvider" ADD VALUE 'OPENAI';

-- AlterTable
ALTER TABLE "platform_config" ADD COLUMN     "openai_translate_model" TEXT;
