-- AlterTable
ALTER TABLE "Task" ADD COLUMN "capturedData" JSONB;
ALTER TABLE "Task" ADD COLUMN "deliverables" JSONB;

-- AlterTable
ALTER TABLE "TaskStep" ADD COLUMN "requiredApp" TEXT;
ALTER TABLE "TaskStep" ADD COLUMN "stage" TEXT;
