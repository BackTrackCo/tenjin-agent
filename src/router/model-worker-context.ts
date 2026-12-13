export function isModelWorkerProcess(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.EVERVERB_MODEL_WORKER === '1';
}
