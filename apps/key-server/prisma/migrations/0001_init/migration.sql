-- CreateTable
CREATE TABLE "User" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "email" TEXT NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "connectorHash" TEXT
);

-- CreateTable
CREATE TABLE "Document" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "ownerId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "createdAt" DATETIME NOT NULL,
    "expiresAt" DATETIME NOT NULL,
    "rotateEverySec" INTEGER NOT NULL,
    "mask" TEXT NOT NULL,
    "validUntil" DATETIME,
    "failures" INTEGER NOT NULL DEFAULT 0,
    "shredded" BOOLEAN NOT NULL DEFAULT false,
    CONSTRAINT "Document_ownerId_fkey" FOREIGN KEY ("ownerId") REFERENCES "User" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "Material" (
    "docId" TEXT NOT NULL PRIMARY KEY,
    "wrappedDek" BLOB NOT NULL,
    "wrappedPassword" BLOB NOT NULL,
    "file" BLOB NOT NULL,
    "maskedPages" BLOB NOT NULL,
    CONSTRAINT "Material_docId_fkey" FOREIGN KEY ("docId") REFERENCES "Document" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "AccessLog" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "docId" TEXT NOT NULL,
    "at" DATETIME NOT NULL,
    "actor" TEXT NOT NULL,
    "result" TEXT NOT NULL,
    CONSTRAINT "AccessLog_docId_fkey" FOREIGN KEY ("docId") REFERENCES "Document" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

-- CreateIndex
CREATE UNIQUE INDEX "User_connectorHash_key" ON "User"("connectorHash");

-- CreateIndex
CREATE INDEX "Document_ownerId_idx" ON "Document"("ownerId");

-- CreateIndex
CREATE INDEX "Document_shredded_expiresAt_idx" ON "Document"("shredded", "expiresAt");

-- CreateIndex
CREATE INDEX "Document_shredded_validUntil_idx" ON "Document"("shredded", "validUntil");

-- CreateIndex
CREATE INDEX "AccessLog_docId_id_idx" ON "AccessLog"("docId", "id");
