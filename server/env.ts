import fs from "node:fs";
import path from "node:path";

/**
 * Node 20.12+ ships an .env loader, so no dependency is needed. This module is
 * imported first by the server entry point and by the model client, which means
 * process.env is populated before anything reads it.
 */
const envPath = path.join(process.cwd(), ".env");
const loadEnvFile = (process as unknown as { loadEnvFile?: (file: string) => void }).loadEnvFile;

export const envFilePresent = fs.existsSync(envPath);

if (envFilePresent && typeof loadEnvFile === "function") {
  try {
    loadEnvFile(envPath);
  } catch (err) {
    console.error(`[env] could not read ${envPath}: ${err instanceof Error ? err.message : String(err)}`);
  }
}
