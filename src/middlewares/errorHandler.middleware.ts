import { Request, Response, NextFunction } from 'express';
import { nodeEnv } from '../config/env.js';

// Error 404 para rutas inexistentes
export function notFoundHandler(req: Request, res: Response): void {
  res.status(404).json({
    error: 'Ruta no encontrada',
    path: req.path,
    method: req.method,
  });
}

// Error handler global (debe ir al final de app.ts)
export function globalErrorHandler(
  err: any,
  req: Request,
  res: Response,
  next: NextFunction,
): void {
  // Log del error real (solo server-side)
  console.error(`[ERROR] ${req.method} ${req.path}:`, {
    message: err?.message,
    stack: nodeEnv === 'development' ? err?.stack : undefined,
    code: err?.code,
  });

  // Si la respuesta ya fue enviada, delegar al handler por defecto de Express
  if (res.headersSent) {
    next(err);
    return;
  }

  // Errores de validación de express-validator
  if (typeof err?.array === 'function') {
    const validationErrors = err.array();
    if (Array.isArray(validationErrors)) {
      res.status(400).json({
        error: 'Error de validación',
        details: validationErrors.map((e: any) => ({
          field: e.path,
          message: e.msg,
        })),
      });
      return;
    }
  }

  // Errores de Multer (uploads)
  if (err?.code === 'LIMIT_FILE_SIZE') {
    res.status(413).json({
      error: 'Archivo demasiado grande',
      maxSize: '5MB',
    });
    return;
  }
  if (err?.code === 'LIMIT_UNEXPECTED_FILE') {
    res.status(400).json({
      error: 'Campo de archivo inesperado',
    });
    return;
  }

  // Errores de PostgreSQL (códigos conocidos de constraint violation)
  if (typeof err?.code === 'string' && err.code.startsWith('23')) {
    // 23505: unique_violation
    if (err.code === '23505') {
      res.status(409).json({
        error: 'Ya existe un registro con esos datos',
      });
      return;
    }
    // 23503: foreign_key_violation
    if (err.code === '23503') {
      res.status(400).json({
        error: 'Referencia a registro inexistente',
      });
      return;
    }
    // Otros errores de constraint
    res.status(400).json({
      error: 'Error de integridad de datos',
    });
    return;
  }

  // Error genérico
  const statusCode: number = err?.statusCode || err?.status || 500;
  const isClientError = statusCode >= 400 && statusCode < 500;
  // Los 4xx son intencionales (400/401/403/404...): su mensaje siempre es seguro de exponer.
  // Los 5xx se enmascaran en producción para no filtrar detalles internos.
  const message: string =
    isClientError || nodeEnv === 'development'
      ? err?.message || 'Error'
      : 'Error interno del servidor';

  res.status(statusCode).json({ error: message });
}
