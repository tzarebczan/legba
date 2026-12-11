export class JobError extends Error {
  constructor(code, message, status = 400) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

export function errorResult(error) {
  if (error instanceof JobError) return { code: error.code, message: error.message };
  return { code: 'INTERNAL', message: 'Unexpected runtime failure.' };
}
