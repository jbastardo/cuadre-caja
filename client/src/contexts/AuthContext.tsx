import { createContext, useContext, useState, useEffect, type ReactNode } from "react";
import type { UserPublic } from "@shared/schema";

export interface LoginStepResult {
  require2faSetup?: boolean;
  require2faVerify?: boolean;
  secret?: string;
  otpauthUri?: string;
  email?: string;
  nombre?: string;
}

interface AuthContextType {
  user: UserPublic | null;
  login: (email: string, password: string) => Promise<LoginStepResult | void>;
  verify2fa: (code: string) => Promise<void>;
  logout: () => void;
  isLoading: boolean;
}

const AuthContext = createContext<AuthContextType | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<UserPublic | null>(null);
  const [isLoading, setIsLoading] = useState(true);

  useEffect(() => {
    let active = true;
    fetch("/api/auth/me", { credentials: "include" })
      .then(async (res) => {
        if (!res.ok) {
          localStorage.removeItem("cuadre_user");
          if (active) setUser(null);
          return;
        }
        const u = await res.json();
        if (active && u?.email) {
          setUser(u);
          localStorage.setItem("cuadre_user", JSON.stringify(u));
        }
      })
      .catch(() => {
        localStorage.removeItem("cuadre_user");
        if (active) setUser(null);
      })
      .finally(() => {
        if (active) setIsLoading(false);
      });
    return () => { active = false; };
  }, []);

  const login = async (email: string, password: string): Promise<LoginStepResult | void> => {
    const res = await fetch("/api/auth/login", {
      method: "POST",
      credentials: "include",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email, password }),
    });
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      throw new Error(body.error || "Error de autenticación");
    }
    const data = await res.json();
    if (data?.require2faSetup || data?.require2faVerify) {
      return data as LoginStepResult;
    }
    setUser(data);
    localStorage.setItem("cuadre_user", JSON.stringify(data));
  };

  const verify2fa = async (code: string) => {
    const res = await fetch("/api/auth/2fa/verify", {
      method: "POST",
      credentials: "include",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code }),
    });
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      throw new Error(body.error || "Código 2FA inválido");
    }
    const userData = await res.json();
    setUser(userData);
    localStorage.setItem("cuadre_user", JSON.stringify(userData));
  };

  const logout = () => {
    fetch("/api/auth/logout", { method: "POST", credentials: "include" }).catch(() => {});
    setUser(null);
    localStorage.removeItem("cuadre_user");
  };

  return (
    <AuthContext.Provider value={{ user, login, verify2fa, logout, isLoading }}>
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth() {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error("useAuth must be used within AuthProvider");
  return ctx;
}
