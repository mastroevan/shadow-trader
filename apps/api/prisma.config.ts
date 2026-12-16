import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";
import { defineConfig } from "prisma/config";

const configDir =
  typeof __dirname !== "undefined"
    ? __dirname
    : path.dirname(fileURLToPath(import.meta.url));

const envCandidates = [
  path.resolve(configDir, "../..", ".env"),
  path.resolve(configDir, ".env"),
  path.resolve(process.cwd(), ".env"),
];
const envPath = envCandidates.find((candidate) => fs.existsSync(candidate)) ?? envCandidates[0];

dotenv.config({ path: envPath });

export default defineConfig({
  schema: "prisma/schema.prisma",
  migrations: {
    path: "prisma/migrations",
  },
  datasource: {
    url: process.env.DATABASE_URL,
  },
});