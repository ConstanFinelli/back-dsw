import { Request, Response, NextFunction } from "express";
import Jwt, { SignOptions } from "jsonwebtoken";
import { User } from "../user/user.entities";

export interface AuthenticatedRequest extends Request {
  user?: {
    id: number;
    email: string;
    category: string;
    name: string;
  };
}

// verifica si el usuario está autenticado y tiene el token válido
// se define el tipo de usuario y se agrega al request
export function authenticateWithCategories(allowedCategories: string[]) {
 
  return (req: AuthenticatedRequest, res: Response, next: NextFunction): void => {
    
    const token = req.headers.authorization?.split(" ")[1];
    
    if (!token) {
      res.status(401).json({ message: "Access token is missing" });
      return;
    }

    Jwt.verify(token, process.env.JWT_SECRET as string, (err, decoded: any) => {
      if (err) {
        // 401: el cliente no está autenticado (token ausente, inválido o expirado).
        // 403 queda reservado para "autenticado pero sin permisos".
        res.status(401).json({ message: "Invalid or expired token" });
        return;
      }
      

      // Verificar que la categoría del usuario está en las permitidas
      if (!allowedCategories.includes(decoded.category)) {
        res.status(403).json({ 
          message: "Access denied. Insufficient permissions",
          required: allowedCategories,
          current: decoded.category
        });
        return;
      }
      
      req.user = decoded as AuthenticatedRequest["user"];
      next();
    });
  };
}

export function createToken(user: User): string { // crea el JWT
  const jwtSecret = process.env.JWT_SECRET;
  
  if (!jwtSecret) {
    throw new Error('JWT_SECRET environment variable is not defined');
  }
  
  return Jwt.sign(
    {
      id: user.id,
      email: user.email,
      category: user.category.usertype, // Acceder al usertype de la relación Category
      name: user.name
    },
    jwtSecret,
    {
      expiresIn: (process.env.JWT_EXPIRES_IN || '1h') as SignOptions['expiresIn'],
    }
  );
}