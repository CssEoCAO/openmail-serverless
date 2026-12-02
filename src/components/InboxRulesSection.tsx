import { useEffect, useState } from "react";
import { Filter, Loader2, Plus, Trash2 } from "lucide-react";
import {
  createAdminInboxRule,
  deleteAdminInboxRule,
  fetchAdminInboxRules,
  updateAdminInboxRule,
  type InboxRule,
  type InboxRuleAction,
  type InboxRuleMatchType,
} from "@/lib/api";
import { SectionHeader } from "@/components/PageForm";
import { cn } from "@/lib/utils";
import { tx } from "@/lib/i18n";

const EXACT_EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * Admin section for recipient-level inbound rules (`drop` and `auto_read`),
 * matching by exact address or leading prefix.
 */
export default function InboxRulesSection() {
  const [rules, setRules] = useState<InboxRule[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [matchType, setMatchType] = useState<InboxRuleMatchType>("prefix");
  const [pattern, setPattern] = useState("");
  const [action, setAction] = useState<InboxRuleAction>("auto_read");
  const [note, setNote] = useState("");
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);

  const [actionError, setActionError] = useState<string | null>(null);
  const [savingId, setSavingId] = useState<string | null>(null);
  const [confirmingDeleteId, setConfirmingDeleteId] = useState<string | null>(
    null,
  );
  const [deletingId, setDeletingId] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    fetchAdminInboxRules()
      .then((rows) => {
        if (!cancelled) setRules(rows);
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setLoadError(
            err instanceof Error && err.message.trim() !== ""
              ? err.message
              : tx("Não deu para carregar as regras de recebimento."),
          );
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  async function handleCreate(e: React.FormEvent) {
    e.preventDefault();
    const normalized = pattern.trim().toLowerCase();
    if (!normalized) return;

    if (matchType === "exact" && !EXACT_EMAIL_RE.test(normalized)) {
      setCreateError(tx("Informe um e-mail completo para regra exata."));
      return;
    }
    if (matchType === "prefix") {
      if (normalized.length < 2) {
        setCreateError(tx("O prefixo precisa ter pelo menos 2 caracteres."));
        return;
      }
      if (normalized.startsWith("@") || /\s/.test(normalized)) {
        setCreateError(tx("O prefixo não pode começar com @ nem ter espaços."));
        return;
      }
    }

    setCreating(true);
    setCreateError(null);
    setActionError(null);
    try {
      const created = await createAdminInboxRule({
        pattern: normalized,
        matchType,
        action,
        note: note.trim() || null,
      });
      setRules((prev) => [created, ...prev]);
      setPattern("");
      setNote("");
    } catch (err) {
      setCreateError(
        err instanceof Error && err.message.trim() !== ""
          ? err.message
          : tx("Não deu para criar a regra."),
      );
    } finally {
      setCreating(false);
    }
  }

  async function handleChangeAction(rule: InboxRule, next: InboxRuleAction) {
    if (rule.action === next) return;
    const before = rule.action;
    setActionError(null);
    setSavingId(rule.id);
    setRules((prev) =>
      prev.map((r) => (r.id === rule.id ? { ...r, action: next } : r)),
    );
    try {
      const updated = await updateAdminInboxRule(rule.id, { action: next });
      setRules((prev) => prev.map((r) => (r.id === rule.id ? updated : r)));
    } catch (err) {
      setRules((prev) =>
        prev.map((r) => (r.id === rule.id ? { ...r, action: before } : r)),
      );
      setActionError(
        err instanceof Error && err.message.trim() !== ""
          ? err.message
          : tx("Não deu para atualizar a regra."),
      );
    } finally {
      setSavingId((curr) => (curr === rule.id ? null : curr));
    }
  }

  async function handleDelete(rule: InboxRule) {
    setDeletingId(rule.id);
    setActionError(null);
    try {
      await deleteAdminInboxRule(rule.id);
      setRules((prev) => prev.filter((r) => r.id !== rule.id));
      setConfirmingDeleteId(null);
    } catch (err) {
      setActionError(
        err instanceof Error && err.message.trim() !== ""
          ? err.message
          : tx("Não deu para excluir a regra."),
      );
    } finally {
      setDeletingId((curr) => (curr === rule.id ? null : curr));
    }
  }

  return (
    <section className="mt-8 space-y-4" data-testid="inbox-rules-section">
      <SectionHeader
        icon={Filter}
        title={tx("Regras de recebimento")}
        subtitle={tx(
          "Silencie ou descarte e-mails novos pelo destinatário, por endereço exato ou prefixo. Só vale para o que chegar depois.",
        )}
      />

      {/* Create form */}
      <form
        onSubmit={handleCreate}
        className="rounded-[8px] bg-card p-4 ring-1 ring-border"
        data-testid="inbox-rule-create-form"
      >
        <div className="mb-2 text-xs font-medium text-text-secondary">
          {tx("Nova regra")}
        </div>
        <div className="grid grid-cols-1 gap-2 md:grid-cols-[120px_minmax(0,1.3fr)_175px_minmax(0,1.1fr)_auto]">
          <select
            value={matchType}
            onChange={(e) => {
              setMatchType(e.currentTarget.value as InboxRuleMatchType);
              setCreateError(null);
            }}
            aria-label={tx("Tipo de correspondência")}
            data-testid="inbox-rule-match-type"
            className="h-10 rounded-[6px] border border-border bg-card px-3 text-sm text-text-primary focus:outline-none focus:ring-2 focus:ring-text-primary/15 md:h-9"
          >
            <option value="prefix">{tx("Prefixo")}</option>
            <option value="exact">{tx("Exato")}</option>
          </select>

          <input
            type="text"
            required
            value={pattern}
            onChange={(e) => {
              setPattern(e.currentTarget.value);
              setCreateError(null);
            }}
            aria-label={tx("Padrão do destinatário")}
            placeholder={
              matchType === "exact"
                ? tx("caixa@exemplo.com")
                : tx("teste- ou dmarc@")
            }
            data-testid="inbox-rule-pattern"
            className="h-10 min-w-0 rounded-[6px] border border-border bg-card px-3 text-sm text-text-primary placeholder:text-text-tertiary focus:outline-none focus:ring-2 focus:ring-text-primary/15 md:h-9"
          />

          <select
            value={action}
            onChange={(e) =>
              setAction(e.currentTarget.value as InboxRuleAction)
            }
            aria-label={tx("Ação")}
            data-testid="inbox-rule-action"
            className="h-10 rounded-[6px] border border-border bg-card px-3 text-sm text-text-primary focus:outline-none focus:ring-2 focus:ring-text-primary/15 md:h-9"
          >
            <option value="auto_read">{tx("Marcar como lido")}</option>
            <option value="drop">{tx("Descartar")}</option>
          </select>

          <input
            type="text"
            maxLength={500}
            value={note}
            onChange={(e) => setNote(e.currentTarget.value)}
            aria-label={tx("Observação (opcional)")}
            placeholder={tx("Observação (opcional)")}
            data-testid="inbox-rule-note"
            className="h-10 min-w-0 rounded-[6px] border border-border bg-card px-3 text-sm text-text-primary placeholder:text-text-tertiary focus:outline-none focus:ring-2 focus:ring-text-primary/15 md:h-9"
          />

          <button
            type="submit"
            disabled={creating || pattern.trim() === ""}
            data-testid="inbox-rule-create-button"
            className="inline-flex h-10 items-center justify-center gap-1.5 rounded-[6px] bg-primary px-4 text-sm font-medium text-primary-foreground transition-colors hover:bg-primary/90 disabled:opacity-50 md:h-9"
          >
            {creating ? (
              <Loader2 size={14} className="animate-spin" />
            ) : (
              <Plus size={14} />
            )}
            {creating ? tx("Salvando…") : tx("Adicionar")}
          </button>
        </div>

        <p className="mt-2 text-[11px] font-light text-text-tertiary">
          {tx(
            "Descartar: ignora em silêncio sem salvar nem devolver erro. Marcar como lido: salva pesquisável já lido, sem notificação, webhook, encaminhamento ou IA de spam. Regra exata vence prefixo.",
          )}
        </p>

        {createError && (
          <p
            role="alert"
            data-testid="inbox-rule-create-error"
            className="mt-2 break-words text-xs font-medium text-destructive"
          >
            {createError}
          </p>
        )}
      </form>

      {actionError && (
        <div
          role="alert"
          data-testid="inbox-rule-action-error"
          className="flex items-start justify-between gap-3 rounded-[8px] border border-destructive/30 bg-destructive/10 px-4 py-3 text-xs text-destructive"
        >
          <p className="min-w-0 flex-1 break-words">{actionError}</p>
          <button
            type="button"
            onClick={() => setActionError(null)}
            aria-label={tx("Fechar aviso")}
            className="shrink-0 font-medium underline-offset-2 hover:underline"
          >
            {tx("Fechar")}
          </button>
        </div>
      )}

      {/* List */}
      <div className="overflow-hidden rounded-[8px] bg-card ring-1 ring-border">
        {loading ? (
          <p className="px-5 py-6 text-xs font-light text-text-tertiary">
            {tx("Carregando…")}
          </p>
        ) : loadError ? (
          <p
            role="alert"
            data-testid="inbox-rules-load-error"
            className="px-5 py-4 text-xs text-destructive"
          >
            {loadError}
          </p>
        ) : rules.length === 0 ? (
          <p
            data-testid="inbox-rules-empty"
            className="px-5 py-8 text-center text-sm text-text-tertiary"
          >
            {tx("Nenhuma regra de recebimento ainda.")}
          </p>
        ) : (
          <ul className="divide-y divide-border/60">
            {rules.map((rule) => {
              const isDrop = rule.action === "drop";
              const isSaving = savingId === rule.id;
              const isConfirming = confirmingDeleteId === rule.id;
              const isDeleting = deletingId === rule.id;
              return (
                <li
                  key={rule.id}
                  data-testid="inbox-rule-row"
                  data-rule-pattern={rule.pattern}
                  data-rule-match-type={rule.matchType}
                  data-rule-action={rule.action}
                  className="flex flex-col gap-3 px-4 py-3.5 sm:flex-row sm:items-center sm:justify-between sm:px-5"
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="break-all font-mono text-sm font-medium text-text-primary">
                        {rule.pattern}
                      </span>
                      <span className="inline-flex items-center rounded-full bg-bg-muted px-2 py-0.5 text-[10px] font-medium text-text-secondary ring-1 ring-border">
                        {rule.matchType === "exact"
                          ? tx("Exato")
                          : tx("Prefixo")}
                      </span>
                      <span
                        className={cn(
                          "inline-flex items-center rounded-full px-2 py-0.5 text-[10px] font-medium ring-1",
                          isDrop
                            ? "bg-destructive/10 text-destructive ring-destructive/30"
                            : "bg-primary-soft text-primary-ink ring-primary/20",
                        )}
                      >
                        {isDrop ? tx("Descartar") : tx("Marcar como lido")}
                      </span>
                    </div>
                    {rule.note && (
                      <p className="mt-1 break-words text-xs font-light text-text-tertiary">
                        {rule.note}
                      </p>
                    )}
                  </div>

                  <div className="flex flex-wrap items-center gap-2 sm:shrink-0">
                    <select
                      value={rule.action}
                      disabled={isSaving || isDeleting}
                      onChange={(e) =>
                        handleChangeAction(
                          rule,
                          e.currentTarget.value as InboxRuleAction,
                        )
                      }
                      aria-label={tx("Ação para {0}", rule.pattern)}
                      data-testid="inbox-rule-row-action"
                      className="h-10 rounded-[6px] border border-border bg-card px-2.5 text-xs font-medium text-text-primary focus:outline-none focus:ring-2 focus:ring-text-primary/15 disabled:opacity-50 sm:h-8"
                    >
                      <option value="auto_read">
                        {tx("Marcar como lido")}
                      </option>
                      <option value="drop">{tx("Descartar")}</option>
                    </select>

                    {isConfirming ? (
                      <div className="flex items-center gap-1.5">
                        <button
                          type="button"
                          disabled={isDeleting}
                          onClick={() => handleDelete(rule)}
                          data-testid="inbox-rule-confirm-delete"
                          className="inline-flex h-10 items-center gap-1 rounded-[6px] bg-destructive px-3 text-xs font-medium text-white transition-colors hover:bg-destructive/90 disabled:opacity-50 sm:h-8"
                        >
                          {isDeleting ? (
                            <Loader2 size={12} className="animate-spin" />
                          ) : null}
                          {tx("Confirmar")}
                        </button>
                        <button
                          type="button"
                          disabled={isDeleting}
                          onClick={() => setConfirmingDeleteId(null)}
                          className="inline-flex h-10 items-center rounded-[6px] border border-border bg-card px-3 text-xs font-medium text-text-secondary transition-colors hover:bg-bg-muted sm:h-8"
                        >
                          {tx("Cancelar")}
                        </button>
                      </div>
                    ) : (
                      <button
                        type="button"
                        onClick={() => setConfirmingDeleteId(rule.id)}
                        aria-label={tx("Excluir regra {0}", rule.pattern)}
                        data-testid="inbox-rule-delete-button"
                        className="inline-flex h-10 items-center gap-1 rounded-[6px] border border-border bg-card px-3 text-xs font-medium text-text-secondary transition-colors hover:border-destructive/40 hover:bg-destructive/10 hover:text-destructive sm:h-8"
                      >
                        <Trash2 size={12} />
                        {tx("Excluir")}
                      </button>
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </section>
  );
}
