-- AlterTable
ALTER TABLE "user_properties" ADD COLUMN     "user_edited_fields" TEXT[] DEFAULT ARRAY[]::TEXT[];
