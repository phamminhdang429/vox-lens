export class AppError extends Error {
  constructor(status, message, code = "error") {
    super(message);
    this.name = "AppError";
    this.status = status;
    this.code = code;
  }
}
