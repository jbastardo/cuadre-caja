import { useState } from "react";
import { useAuth } from "@/contexts/AuthContext";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Card, CardHeader, CardTitle, CardContent } from "@/components/ui/card";
import { toast } from "@/hooks/use-toast";

export default function Login() {
  const { login, verify2fa } = useAuth();
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [loading, setLoading] = useState(false);

  const [step, setStep] = useState<"LOGIN" | "2FA_SETUP" | "2FA_VERIFY">("LOGIN");
  const [totpSecret, setTotpSecret] = useState("");
  const [otpauthUri, setOtpauthUri] = useState("");
  const [otpCode, setOtpCode] = useState("");
  const [copied, setCopied] = useState(false);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setLoading(true);
    try {
      const res = await login(email, password);
      if (res?.require2faSetup) {
        setTotpSecret(res.secret || "");
        setOtpauthUri(res.otpauthUri || "");
        setOtpCode("");
        setStep("2FA_SETUP");
      } else if (res?.require2faVerify) {
        setOtpCode("");
        setStep("2FA_VERIFY");
      }
    } catch (err: any) {
      toast({ title: "Error", description: err.message, variant: "destructive" });
    } finally {
      setLoading(false);
    }
  };

  const handleVerify2fa = async (e: React.FormEvent) => {
    e.preventDefault();
    const clean = otpCode.replace(/\D/g, "");
    if (clean.length !== 6) {
      toast({ title: "Error", description: "Ingresa el código de 6 dígitos", variant: "destructive" });
      return;
    }
    setLoading(true);
    try {
      await verify2fa(clean);
    } catch (err: any) {
      toast({ title: "Error", description: err.message, variant: "destructive" });
    } finally {
      setLoading(false);
    }
  };

  const handleCopySecret = async () => {
    if (!totpSecret) return;
    try {
      await navigator.clipboard.writeText(totpSecret);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {}
  };

  return (
    <div className="min-h-screen flex items-center justify-center bg-gradient-to-br from-[#0A4083] to-[#0d5298] p-4">
      <Card className="w-full max-w-sm">
        <CardHeader className="text-center">
          <div className="mx-auto mb-2 w-12 h-12 rounded-full bg-[#0A4083] flex items-center justify-center">
            <span className="text-white text-xl font-bold">O</span>
          </div>
          <CardTitle className="text-xl">
            {step === "LOGIN" && "Cuadre de Caja"}
            {step === "2FA_SETUP" && "Configurar 2FA"}
            {step === "2FA_VERIFY" && "Verificación 2FA"}
          </CardTitle>
          <p className="text-sm text-muted-foreground">
            {step === "LOGIN" && "ONPROTEC — Control POS"}
            {step === "2FA_SETUP" && "Escanea el QR con Google Authenticator o Authy"}
            {step === "2FA_VERIFY" && "Ingresa el código de 6 dígitos de tu autenticador"}
          </p>
        </CardHeader>
        <CardContent>
          {step === "LOGIN" && (
            <form onSubmit={handleSubmit} className="space-y-4">
              <div className="space-y-2">
                <Label htmlFor="email">Email</Label>
                <Input
                  id="email"
                  type="email"
                  placeholder="correo@onprotec.com"
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  required
                />
              </div>
              <div className="space-y-2">
                <Label htmlFor="password">Contraseña</Label>
                <Input
                  id="password"
                  type="password"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  required
                />
              </div>
              <Button type="submit" className="w-full" disabled={loading}>
                {loading ? "Ingresando..." : "Ingresar"}
              </Button>
            </form>
          )}

          {step === "2FA_SETUP" && (
            <form onSubmit={handleVerify2fa} className="space-y-4">
              {otpauthUri && (
                <div className="flex justify-center p-3 rounded-lg border bg-white">
                  <img
                    src={`https://api.qrserver.com/v1/create-qr-code/?size=190x190&data=${encodeURIComponent(otpauthUri)}`}
                    alt="QR 2FA Google Authenticator"
                    className="w-44 h-44"
                  />
                </div>
              )}
              {totpSecret && (
                <div className="space-y-1">
                  <Label className="text-xs text-muted-foreground">Clave manual</Label>
                  <div className="flex items-center gap-2">
                    <code className="flex-1 px-2 py-1.5 rounded bg-muted font-mono text-xs break-all select-all">
                      {totpSecret}
                    </code>
                    <Button type="button" variant="outline" size="sm" onClick={handleCopySecret}>
                      {copied ? "Copiado" : "Copiar"}
                    </Button>
                  </div>
                </div>
              )}
              <div className="space-y-2">
                <Label htmlFor="otp-setup">Código de 6 dígitos</Label>
                <Input
                  id="otp-setup"
                  type="text"
                  inputMode="numeric"
                  autoComplete="one-time-code"
                  autoFocus
                  maxLength={6}
                  placeholder="000000"
                  className="text-center font-mono text-xl tracking-widest"
                  value={otpCode}
                  onChange={(e) => setOtpCode(e.target.value.replace(/\D/g, ""))}
                  required
                />
              </div>
              <Button type="submit" className="w-full" disabled={loading || otpCode.length < 6}>
                {loading ? "Verificando..." : "Activar 2FA e Ingresar"}
              </Button>
              <Button type="button" variant="ghost" className="w-full" onClick={() => setStep("LOGIN")} disabled={loading}>
                Volver
              </Button>
            </form>
          )}

          {step === "2FA_VERIFY" && (
            <form onSubmit={handleVerify2fa} className="space-y-4">
              <div className="space-y-2">
                <Label htmlFor="otp-verify">Código de seguridad (6 dígitos)</Label>
                <Input
                  id="otp-verify"
                  type="text"
                  inputMode="numeric"
                  autoComplete="one-time-code"
                  autoFocus
                  maxLength={6}
                  placeholder="000000"
                  className="text-center font-mono text-xl tracking-widest"
                  value={otpCode}
                  onChange={(e) => setOtpCode(e.target.value.replace(/\D/g, ""))}
                  required
                />
              </div>
              <Button type="submit" className="w-full" disabled={loading || otpCode.length < 6}>
                {loading ? "Verificando..." : "Verificar Código"}
              </Button>
              <Button type="button" variant="ghost" className="w-full" onClick={() => setStep("LOGIN")} disabled={loading}>
                Volver
              </Button>
            </form>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
