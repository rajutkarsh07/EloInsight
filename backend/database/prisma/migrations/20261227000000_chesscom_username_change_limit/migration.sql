-- AlterTable: count validated Chess.com username changes (max 2, enforced by the API)
ALTER TABLE "users"
ADD COLUMN "chess_com_username_changes_used" INTEGER NOT NULL DEFAULT 0;
