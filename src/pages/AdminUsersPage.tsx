import { useEffect, useState } from "react";
import { Navigate } from "react-router-dom";
import {
  Check,
  Copy,
  Fingerprint,
  Mail,
  MoreHorizontal,
  Plus,
  ShieldCheck,
  UserPlus,
  Users,
} from "lucide-react";
import { useSession } from "@/lib/auth-client";
import {
  fetchUsers,
  fetchInvites,
  createInvite,
  createUser,
  updateUserRole,
  deleteUser,
  revokeInvite,
} from "@/lib/api";
import type { User, Invite } from "@/lib/api";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import PageHeader, { PageContainer } from "@/components/PageHeader";
import { SectionHeader } from "@/components/PageForm";
import { cn } from "@/lib/utils";
import Monograma from "@/components/Monograma";

import { LOCALE, tx } from "@/lib/i18n";
import { plural } from "@/lib/datas";

function formatDate(ts: number): string {
  return new Date(ts * 1000).toLocaleDateString(LOCALE);
}

function relativeTime(ts: number): string {
  const diff = ts - Date.now() / 1000;
  const abs = Math.abs(diff);
  if (abs < 3600)
    return diff < 0 ? tx("agora há pouco") : tx("em menos de 1 h");
  if (abs < 86400)
    return diff < 0
      ? tx("há {0} h", Math.floor(abs / 3600))
      : tx("em {0} h", Math.floor(abs / 3600));
  const days = Math.floor(abs / 86400);
  return diff < 0 ? tx("há {0} d", days) : tx("em {0} d", days);
}

type InviteStatus = "pending" | "used" | "expired";
function inviteStatus(invite: Invite): InviteStatus {
  if (invite.usedBy || invite.usedAt) return "used";
  if (invite.expiresAt !== null && invite.expiresAt * 1000 < Date.now())
    return "expired";
  return "pending";
}

const INVITE_STATUS_META: Record<
  InviteStatus,
  { label: string; chipClass: string }
> = {
  pending: {
    label: tx("Aberto"),
    chipClass: "bg-success-subtle text-success ring-success/30",
  },
  used: {
    label: tx("Aceito"),
    chipClass: "bg-primary-soft text-primary-ink ring-primary/20",
  },
  expired: {
    label: tx("Expirado"),
    chipClass: "bg-bg-muted text-text-tertiary ring-border",
  },
};

export default function AdminUsersPage() {
  const { data: session } = useSession();
  const [users, setUsers] = useState<User[]>([]);
  const [invites, setInvites] = useState<Invite[]>([]);
  const [loading, setLoading] = useState(true);

  const [addUserDialogOpen, setAddUserDialogOpen] = useState(false);
  const [newUserRole, setNewUserRole] = useState<"admin" | "member">("member");
  const [newUserName, setNewUserName] = useState("");
  const [newUserEmail, setNewUserEmail] = useState("");
  const [newUserPassword, setNewUserPassword] = useState("");
  const [addUserLoading, setAddUserLoading] = useState(false);
  const [addUserError, setAddUserError] = useState("");

  const [inviteDialogOpen, setInviteDialogOpen] = useState(false);
  const [inviteRole, setInviteRole] = useState<"admin" | "member">("member");
  const [inviteEmail, setInviteEmail] = useState("");
  const [inviteNoExpiry, setInviteNoExpiry] = useState(true);
  const [inviteExpiry, setInviteExpiry] = useState("7");
  const [generatedLink, setGeneratedLink] = useState("");
  const [generatedExpiresDays, setGeneratedExpiresDays] = useState<
    number | null
  >(null);
  const [inviteLoading, setInviteLoading] = useState(false);
  const [inviteError, setInviteError] = useState("");
  const [copied, setCopied] = useState(false);
  const [copiedInviteId, setCopiedInviteId] = useState<string | null>(null);
  const [actionError, setActionError] = useState("");

  async function loadData() {
    setLoading(true);
    try {
      const [u, i] = await Promise.all([fetchUsers(), fetchInvites()]);
      setUsers(u);
      setInvites(i);
    } catch {
      // ignore
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    if (session?.user?.role === "admin") loadData();
  }, [session]);

  if (session?.user?.role !== "admin") {
    return <Navigate to="/" replace />;
  }

  async function handleCreateUser(e: React.FormEvent) {
    e.preventDefault();
    setAddUserError("");
    setAddUserLoading(true);
    try {
      await createUser({
        name: newUserName.trim(),
        email: newUserEmail.trim(),
        password: newUserPassword,
        role: newUserRole,
      });
      setAddUserDialogOpen(false);
      setNewUserName("");
      setNewUserEmail("");
      setNewUserPassword("");
      setNewUserRole("member");
      await loadData();
    } catch (err) {
      setAddUserError(
        err instanceof Error
          ? err.message
          : tx("Não deu para adicionar o usuário."),
      );
    } finally {
      setAddUserLoading(false);
    }
  }

  async function handleCreateInvite() {
    let expiresInDays: number | null = null;
    if (!inviteNoExpiry) {
      const parsed = Number.parseInt(inviteExpiry, 10);
      if (!Number.isFinite(parsed) || parsed < 1 || parsed > 30) {
        setInviteError(tx("Informe um prazo entre 1 e 30 dias."));
        return;
      }
      expiresInDays = parsed;
    }

    setInviteError("");
    setInviteLoading(true);
    try {
      const invite = await createInvite({
        role: inviteRole,
        email: inviteEmail.trim() || undefined,
        expiresInDays,
      });
      setGeneratedLink(`${window.location.origin}/invite/${invite.token}`);
      setGeneratedExpiresDays(expiresInDays);
      setCopied(false);
      await loadData();
    } catch (err) {
      setInviteError(
        err instanceof Error
          ? err.message
          : tx("Não deu para criar o convite."),
      );
    } finally {
      setInviteLoading(false);
    }
  }

  async function handleCopy() {
    await navigator.clipboard.writeText(generatedLink);
    setCopied(true);
  }

  async function handleCopyInviteLink(invite: Invite) {
    await navigator.clipboard.writeText(
      `${window.location.origin}/invite/${invite.token}`,
    );
    setCopiedInviteId(invite.id);
    window.setTimeout(() => {
      setCopiedInviteId((curr) => (curr === invite.id ? null : curr));
    }, 2000);
  }

  async function handleRoleChange(userId: string, role: "admin" | "member") {
    setActionError("");
    try {
      await updateUserRole(userId, role);
      await loadData();
    } catch (err) {
      setActionError(
        err instanceof Error
          ? err.message
          : tx("Não deu para atualizar o papel."),
      );
      await loadData();
    }
  }

  async function handleDelete(userId: string) {
    if (!confirm(tx("Excluir este usuário? Não dá para desfazer."))) return;
    setActionError("");
    try {
      await deleteUser(userId);
      await loadData();
    } catch (err) {
      setActionError(
        err instanceof Error
          ? err.message
          : tx("Não deu para excluir o usuário."),
      );
      await loadData();
    }
  }

  async function handleRevoke(inviteId: string) {
    if (!confirm(tx("Revogar este convite? Não dá para desfazer."))) return;
    setActionError("");
    try {
      await revokeInvite(inviteId);
      await loadData();
    } catch (err) {
      setActionError(
        err instanceof Error
          ? err.message
          : tx("Não deu para revogar o convite."),
      );
      await loadData();
    }
  }

  return (
    <PageContainer>
      <PageHeader
        title={tx("Usuários")}
        subtitle={tx(
          "Adicione ou convide pessoas, defina o papel de cada uma e veja quem já tem passkey.",
        )}
        action={
          <div className="flex flex-wrap items-center gap-2">
            <Dialog
              open={addUserDialogOpen}
              onOpenChange={(open) => {
                setAddUserDialogOpen(open);
                if (!open) {
                  setNewUserName("");
                  setNewUserEmail("");
                  setNewUserPassword("");
                  setNewUserRole("member");
                  setAddUserError("");
                }
              }}
            >
              <DialogTrigger asChild>
                <button className="inline-flex min-h-10 items-center gap-1.5 rounded-[6px] bg-primary px-4 py-2 text-sm font-medium text-primary-foreground transition-colors hover:bg-primary/90">
                  <UserPlus size={14} />
                  {tx("Adicionar usuário")}
                </button>
              </DialogTrigger>
              <DialogContent className="max-h-[90vh] w-[calc(100%-2rem)] overflow-y-auto border-border bg-card text-text-primary ring-1 ring-border">
                <DialogHeader>
                  <DialogTitle className="text-text-primary">
                    {tx("Adicionar usuário")}
                  </DialogTitle>
                </DialogHeader>
                <form onSubmit={handleCreateUser} className="space-y-4">
                  <div className="space-y-1.5">
                    <span className="text-xs font-medium text-text-secondary">
                      {tx("Papel")}
                    </span>
                    <div className="grid grid-cols-2 gap-2">
                      <RoleButton
                        active={newUserRole === "member"}
                        onClick={() => setNewUserRole("member")}
                        label={tx("Membro")}
                        hint={tx("Só as caixas liberadas")}
                      />
                      <RoleButton
                        active={newUserRole === "admin"}
                        onClick={() => setNewUserRole("admin")}
                        label={tx("Administrador")}
                        hint={tx("Acesso total")}
                      />
                    </div>
                  </div>

                  <div className="space-y-1.5">
                    <label
                      htmlFor="new-user-name"
                      className="block text-xs font-medium text-text-secondary"
                    >
                      {tx("Nome")}
                    </label>
                    <input
                      id="new-user-name"
                      type="text"
                      required
                      maxLength={100}
                      autoComplete="name"
                      value={newUserName}
                      onChange={(e) => setNewUserName(e.target.value)}
                      placeholder={tx("Maria Silva")}
                      className="h-10 w-full rounded-[6px] border border-border bg-card px-3 text-sm text-text-primary placeholder:text-text-tertiary focus:border-primary focus:outline-none"
                    />
                  </div>

                  <div className="space-y-1.5">
                    <label
                      htmlFor="new-user-email"
                      className="block text-xs font-medium text-text-secondary"
                    >
                      {tx("E-mail")}
                    </label>
                    <input
                      id="new-user-email"
                      type="email"
                      required
                      autoComplete="email"
                      value={newUserEmail}
                      onChange={(e) => setNewUserEmail(e.target.value)}
                      placeholder={tx("pessoa@exemplo.com")}
                      className="h-10 w-full rounded-[6px] border border-border bg-card px-3 text-sm text-text-primary placeholder:text-text-tertiary focus:border-primary focus:outline-none"
                    />
                  </div>

                  <div className="space-y-1.5">
                    <label
                      htmlFor="new-user-password"
                      className="block text-xs font-medium text-text-secondary"
                    >
                      {tx("Senha")}
                    </label>
                    <input
                      id="new-user-password"
                      type="password"
                      required
                      minLength={8}
                      maxLength={128}
                      autoComplete="new-password"
                      value={newUserPassword}
                      onChange={(e) => setNewUserPassword(e.target.value)}
                      className="h-10 w-full rounded-[6px] border border-border bg-card px-3 text-sm text-text-primary placeholder:text-text-tertiary focus:border-primary focus:outline-none"
                    />
                    <p className="text-[11px] font-light text-text-tertiary">
                      {tx(
                        "Pelo menos 8 caracteres. A pessoa entra com e-mail e senha no primeiro acesso.",
                      )}
                    </p>
                  </div>

                  {addUserError && (
                    <p className="text-xs text-destructive" role="alert">
                      {addUserError}
                    </p>
                  )}

                  <button
                    type="submit"
                    disabled={addUserLoading}
                    className="min-h-10 w-full rounded-[6px] bg-primary py-2 text-sm font-medium text-primary-foreground transition-colors hover:bg-primary/90 disabled:cursor-not-allowed disabled:opacity-60"
                  >
                    {addUserLoading
                      ? tx("Adicionando…")
                      : tx("Adicionar usuário")}
                  </button>
                </form>
              </DialogContent>
            </Dialog>

            <Dialog
              open={inviteDialogOpen}
              onOpenChange={(open) => {
                setInviteDialogOpen(open);
                if (!open) {
                  setGeneratedLink("");
                  setGeneratedExpiresDays(null);
                  setInviteEmail("");
                  setInviteRole("member");
                  setInviteNoExpiry(true);
                  setInviteExpiry("7");
                  setInviteError("");
                  setCopied(false);
                }
              }}
            >
              <DialogTrigger asChild>
                <button className="inline-flex min-h-10 items-center gap-1.5 rounded-[6px] border border-border bg-card px-4 py-2 text-sm font-medium text-text-primary transition-colors hover:bg-bg-muted">
                  <Plus size={14} />
                  {tx("Convidar")}
                </button>
              </DialogTrigger>
              <DialogContent className="max-h-[90vh] w-[calc(100%-2rem)] overflow-y-auto border-border bg-card text-text-primary ring-1 ring-border">
                <DialogHeader>
                  <DialogTitle className="text-text-primary">
                    {generatedLink ? tx("Convite pronto") : tx("Novo convite")}
                  </DialogTitle>
                </DialogHeader>
                {!generatedLink ? (
                  <div className="space-y-4">
                    <div className="space-y-1.5">
                      <span className="text-xs font-medium text-text-secondary">
                        {tx("Papel")}
                      </span>
                      <div className="grid grid-cols-2 gap-2">
                        <RoleButton
                          active={inviteRole === "member"}
                          onClick={() => setInviteRole("member")}
                          label={tx("Membro")}
                          hint={tx("Só as caixas liberadas")}
                        />
                        <RoleButton
                          active={inviteRole === "admin"}
                          onClick={() => setInviteRole("admin")}
                          label={tx("Administrador")}
                          hint={tx("Acesso total")}
                        />
                      </div>
                    </div>

                    <div className="space-y-1.5">
                      <label
                        htmlFor="invite-email"
                        className="block text-xs font-medium text-text-secondary"
                      >
                        {tx("E-mail")}{" "}
                        <span className="text-text-tertiary">
                          {tx("(opcional)")}
                        </span>
                      </label>
                      <input
                        id="invite-email"
                        type="email"
                        value={inviteEmail}
                        onChange={(e) => setInviteEmail(e.target.value)}
                        placeholder={tx("pessoa@exemplo.com")}
                        className="h-10 w-full rounded-[6px] border border-border bg-card px-3 text-sm text-text-primary placeholder:text-text-tertiary focus:border-primary focus:outline-none"
                      />
                      <p className="text-[11px] font-light text-text-tertiary">
                        {tx(
                          "Prende o convite a um endereço; em branco, qualquer pessoa com o link aceita.",
                        )}
                      </p>
                    </div>

                    <div className="space-y-1.5">
                      <span className="text-xs font-medium text-text-secondary">
                        {tx("Validade")}
                      </span>
                      <div className="grid grid-cols-2 gap-2">
                        <RoleButton
                          active={inviteNoExpiry}
                          onClick={() => {
                            setInviteNoExpiry(true);
                            setInviteError("");
                          }}
                          label={tx("Sem validade")}
                          hint={tx("Não expira até ser usado ou revogado")}
                        />
                        <RoleButton
                          active={!inviteNoExpiry}
                          onClick={() => {
                            setInviteNoExpiry(false);
                            setInviteError("");
                          }}
                          label={tx("Com prazo")}
                          hint={tx("Expira em dias")}
                        />
                      </div>
                    </div>

                    {!inviteNoExpiry && (
                      <div className="space-y-1.5">
                        <label
                          htmlFor="invite-expiry"
                          className="block text-xs font-medium text-text-secondary"
                        >
                          {tx("Vale por (dias)")}
                        </label>
                        <input
                          id="invite-expiry"
                          type="number"
                          min="1"
                          max="30"
                          value={inviteExpiry}
                          onChange={(e) => setInviteExpiry(e.target.value)}
                          className="h-10 w-full rounded-[6px] border border-border bg-card px-3 text-sm text-text-primary focus:border-primary focus:outline-none"
                        />
                      </div>
                    )}

                    {inviteError && (
                      <p className="text-xs text-destructive" role="alert">
                        {inviteError}
                      </p>
                    )}

                    <button
                      onClick={handleCreateInvite}
                      disabled={inviteLoading}
                      className="min-h-10 w-full rounded-[6px] bg-primary py-2 text-sm font-medium text-primary-foreground transition-colors hover:bg-primary/90 disabled:cursor-not-allowed disabled:opacity-60"
                    >
                      {inviteLoading ? tx("Criando…") : tx("Criar convite")}
                    </button>
                  </div>
                ) : (
                  <div className="space-y-3">
                    <p className="text-xs font-light text-text-secondary">
                      {generatedExpiresDays === null ? (
                        tx(
                          "Mande este link. Ele não expira até ser usado ou revogado.",
                        )
                      ) : (
                        <>
                          {tx("Mande este link. Ele vale por")}{" "}
                          {plural(generatedExpiresDays, "dia", "dias")}.
                        </>
                      )}
                    </p>
                    <div className="flex gap-2">
                      <input
                        value={generatedLink}
                        readOnly
                        className="h-10 flex-1 rounded-[6px] border border-border bg-bg-subtle px-3 text-xs text-text-primary focus:outline-none"
                      />
                      <button
                        onClick={handleCopy}
                        className="inline-flex h-10 shrink-0 items-center gap-1.5 rounded-[6px] border border-border bg-card px-3 text-xs font-medium text-text-secondary transition-colors hover:bg-bg-muted hover:text-text-primary"
                      >
                        {copied ? <Check size={12} /> : <Copy size={12} />}
                        {copied ? tx("Copiado") : tx("Copiar")}
                      </button>
                    </div>
                  </div>
                )}
              </DialogContent>
            </Dialog>
          </div>
        }
      />

      <div className="max-w-4xl space-y-6">
        {actionError && (
          <div
            role="alert"
            className="flex items-start justify-between gap-3 rounded-[8px] border border-destructive/30 bg-destructive/10 px-4 py-3 text-xs text-destructive"
          >
            <p className="min-w-0 flex-1 break-words">{actionError}</p>
            <button
              type="button"
              onClick={() => setActionError("")}
              aria-label={tx("Fechar aviso")}
              className="shrink-0 font-medium underline-offset-2 hover:underline"
            >
              {tx("Fechar")}
            </button>
          </div>
        )}

        {/* --- Members --- */}
        <section className="overflow-hidden rounded-[8px] bg-card ring-1 ring-border">
          <div className="border-b border-border px-5 py-4">
            <SectionHeader
              icon={Users}
              title={tx("Pessoas ({0})", users.length)}
              subtitle={tx("Todo mundo com login nesta caixa.")}
            />
          </div>

          {loading ? (
            <p className="px-5 py-6 text-xs font-light text-text-tertiary">
              {tx("Carregando…")}
            </p>
          ) : users.length === 0 ? (
            <EmptyState
              icon={Users}
              title={tx("Ninguém ainda")}
              hint={tx("Convide a primeira pessoa pelo botão acima.")}
            />
          ) : (
            <ul className="divide-y divide-border/60">
              {users.map((user) => {
                const isMe = user.id === session?.user?.id;
                const isAdmin = user.role === "admin";
                return (
                  <li
                    key={user.id}
                    className="flex items-center gap-3 px-5 py-3"
                  >
                    <Monograma nome={user.name} email={user.email} />

                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <p className="truncate text-sm font-medium text-text-primary">
                          {user.name || user.email}
                        </p>
                        {isMe && (
                          <span className="inline-flex items-center rounded-full bg-bg-muted px-1.5 py-0.5 text-[10px] font-medium text-text-tertiary">
                            {tx("você")}
                          </span>
                        )}
                      </div>
                      <p className="truncate text-xs font-light text-text-tertiary">
                        {user.email} {tx("· desde")}{" "}
                        {formatDate(user.createdAt)}
                        <span className="sm:hidden">
                          {" · "}
                          {isAdmin ? tx("Administrador") : tx("Membro")}
                        </span>
                      </p>
                    </div>

                    <div className="hidden shrink-0 items-center gap-2 sm:flex">
                      <UserBadge
                        active={user.hasPasskey}
                        icon={Fingerprint}
                        labelOn="Passkey"
                        labelOff={tx("Sem passkey")}
                      />
                      <UserBadge
                        active={isAdmin}
                        icon={ShieldCheck}
                        labelOn={tx("Administrador")}
                        labelOff={tx("Membro")}
                      />
                    </div>

                    {!isMe && (
                      <DropdownMenu>
                        <DropdownMenuTrigger asChild>
                          <button
                            aria-label={tx("Mais ações")}
                            className="inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-[6px] text-text-tertiary transition-colors hover:bg-bg-muted hover:text-text-primary sm:h-8 sm:w-8"
                          >
                            <MoreHorizontal size={14} />
                          </button>
                        </DropdownMenuTrigger>
                        <DropdownMenuContent
                          align="end"
                          className="border-border bg-card text-text-primary ring-1 ring-border"
                        >
                          <DropdownMenuItem
                            onClick={() =>
                              handleRoleChange(
                                user.id,
                                isAdmin ? "member" : "admin",
                              )
                            }
                            className="text-xs text-text-secondary focus:bg-bg-muted focus:text-text-primary"
                          >
                            {isAdmin
                              ? tx("Tornar membro")
                              : tx("Tornar administrador")}
                          </DropdownMenuItem>
                          <DropdownMenuItem
                            onClick={() => handleDelete(user.id)}
                            className="text-xs text-destructive focus:bg-bg-muted"
                          >
                            {tx("Excluir usuário")}
                          </DropdownMenuItem>
                        </DropdownMenuContent>
                      </DropdownMenu>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </section>

        {/* --- Invitations --- */}
        <section className="overflow-hidden rounded-[8px] bg-card ring-1 ring-border">
          <div className="border-b border-border px-5 py-4">
            <SectionHeader
              icon={Mail}
              title={tx("Convites ({0})", invites.length)}
              subtitle={tx("Convites abertos e os antigos.")}
            />
          </div>

          {invites.length === 0 ? (
            <EmptyState
              icon={UserPlus}
              title={tx("Nenhum convite ainda")}
              hint={tx("Crie um pelo botão acima.")}
            />
          ) : (
            <ul className="divide-y divide-border/60">
              {invites.map((invite) => {
                const status = inviteStatus(invite);
                const meta = INVITE_STATUS_META[status];
                return (
                  <li
                    key={invite.id}
                    className="flex items-center gap-3 px-5 py-3"
                  >
                    <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-bg-muted">
                      <Mail size={14} className="text-text-tertiary" />
                    </span>
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <p className="truncate text-sm font-medium text-text-primary">
                          {invite.email || tx("Convite aberto")}
                        </p>
                        <span
                          className={cn(
                            "inline-flex items-center rounded-full px-2 py-0.5 text-[10px] font-medium ring-1",
                            meta.chipClass,
                          )}
                        >
                          {meta.label}
                        </span>
                        {copiedInviteId === invite.id && (
                          <span className="inline-flex items-center gap-1 text-[10px] font-medium text-success">
                            <Check size={10} />
                            {tx("Link copiado")}
                          </span>
                        )}
                      </div>
                      <p className="truncate text-xs font-light text-text-tertiary">
                        {invite.role === "admin"
                          ? tx("administrador")
                          : tx("membro")}{" "}
                        ·{" "}
                        {status === "expired" && invite.expiresAt !== null
                          ? tx("expirou em {0}", formatDate(invite.expiresAt))
                          : status === "used"
                            ? invite.usedAt
                              ? tx("aceito em {0}", formatDate(invite.usedAt))
                              : tx("aceito")
                            : invite.expiresAt === null
                              ? tx("sem validade")
                              : tx(
                                  "expira {0}",
                                  relativeTime(invite.expiresAt),
                                )}
                      </p>
                    </div>
                    {status === "pending" && (
                      <DropdownMenu>
                        <DropdownMenuTrigger asChild>
                          <button
                            aria-label={tx("Mais ações")}
                            className="inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-[6px] text-text-tertiary transition-colors hover:bg-bg-muted hover:text-text-primary sm:h-8 sm:w-8"
                          >
                            <MoreHorizontal size={14} />
                          </button>
                        </DropdownMenuTrigger>
                        <DropdownMenuContent
                          align="end"
                          className="border-border bg-card text-text-primary ring-1 ring-border"
                        >
                          <DropdownMenuItem
                            onClick={() => handleCopyInviteLink(invite)}
                            className="text-xs text-text-secondary focus:bg-bg-muted focus:text-text-primary"
                          >
                            {tx("Copiar link")}
                          </DropdownMenuItem>
                          <DropdownMenuItem
                            onClick={() => handleRevoke(invite.id)}
                            className="text-xs text-destructive focus:bg-bg-muted"
                          >
                            {tx("Revogar convite")}
                          </DropdownMenuItem>
                        </DropdownMenuContent>
                      </DropdownMenu>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </section>
      </div>
    </PageContainer>
  );
}

/* --------------------------------- helpers --------------------------------- */

function RoleButton({
  active,
  onClick,
  label,
  hint,
}: {
  active: boolean;
  onClick: () => void;
  label: string;
  hint: string;
}) {
  return (
    <button
      type="button"
      aria-pressed={active}
      onClick={onClick}
      className={cn(
        "rounded-[8px] border px-3 py-2 text-left transition-colors",
        active
          ? "border-primary bg-primary-soft"
          : "border-border bg-card hover:bg-bg-muted",
      )}
    >
      <span
        className={cn(
          "block text-xs font-semibold",
          active ? "text-text-primary" : "text-text-secondary",
        )}
      >
        {label}
      </span>
      <span className="block text-[11px] font-light text-text-tertiary">
        {hint}
      </span>
    </button>
  );
}

function UserBadge({
  active,
  icon: Icon,
  labelOn,
  labelOff,
}: {
  active: boolean;
  icon: React.ElementType;
  labelOn: string;
  labelOff: string;
}) {
  return (
    <span
      className={cn(
        "inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10px] font-medium ring-1",
        active
          ? "bg-primary-soft text-primary-ink ring-primary/20"
          : "bg-bg-muted ring-border text-text-tertiary",
      )}
    >
      <Icon size={9} />
      {active ? labelOn : labelOff}
    </span>
  );
}

function EmptyState({
  icon: Icon,
  title,
  hint,
}: {
  icon: React.ElementType;
  title: string;
  hint: string;
}) {
  return (
    <div className="px-5 py-10 text-center">
      <p className="text-sm font-medium text-text-primary">{title}</p>
      <p className="mt-1 text-xs font-light text-text-tertiary">{hint}</p>
    </div>
  );
}
