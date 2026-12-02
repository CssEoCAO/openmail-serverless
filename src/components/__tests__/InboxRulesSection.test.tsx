import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import InboxRulesSection from "@/components/InboxRulesSection";
import {
  createAdminInboxRule,
  deleteAdminInboxRule,
  fetchAdminInboxRules,
  updateAdminInboxRule,
  type InboxRule,
} from "@/lib/api";

vi.mock("@/lib/api", () => ({
  fetchAdminInboxRules: vi.fn(),
  createAdminInboxRule: vi.fn(),
  updateAdminInboxRule: vi.fn(),
  deleteAdminInboxRule: vi.fn(),
}));

const mFetch = vi.mocked(fetchAdminInboxRules);
const mCreate = vi.mocked(createAdminInboxRule);
const mUpdate = vi.mocked(updateAdminInboxRule);
const mDelete = vi.mocked(deleteAdminInboxRule);

const rule = (
  over: Partial<InboxRule> & Pick<InboxRule, "id" | "pattern">,
): InboxRule => ({
  matchType: "prefix",
  action: "auto_read",
  note: null,
  createdAt: 1_700_000_000,
  updatedAt: 1_700_000_000,
  ...over,
});

describe("InboxRulesSection", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("loads and renders existing rules and empty state", async () => {
    mFetch.mockResolvedValueOnce([]);
    const { unmount } = render(<InboxRulesSection />);
    await waitFor(() =>
      expect(screen.getByTestId("inbox-rules-empty")).toBeTruthy(),
    );
    unmount();

    mFetch.mockResolvedValueOnce([
      rule({
        id: "r1",
        pattern: "test-",
        matchType: "prefix",
        action: "drop",
        note: "Test noise",
      }),
      rule({
        id: "r2",
        pattern: "invoices@sub.example.com",
        matchType: "exact",
        action: "auto_read",
      }),
    ]);

    render(<InboxRulesSection />);
    const rows = await screen.findAllByTestId("inbox-rule-row");
    expect(rows).toHaveLength(2);
    expect(rows[0].getAttribute("data-rule-pattern")).toBe("test-");
    expect(rows[0].textContent).toContain("Test noise");
    expect(rows[1].getAttribute("data-rule-pattern")).toBe(
      "invoices@sub.example.com",
    );
  });

  it("validates pattern client-side and creates a normalized rule", async () => {
    mFetch.mockResolvedValueOnce([]);
    const created = rule({
      id: "r-new",
      pattern: "dmarc@",
      matchType: "prefix",
      action: "auto_read",
      note: "DMARC reports",
    });
    mCreate.mockResolvedValueOnce(created);

    render(<InboxRulesSection />);
    await screen.findByTestId("inbox-rules-empty");

    // Rejects invalid 1-char prefix before hitting API.
    fireEvent.change(screen.getByTestId("inbox-rule-pattern"), {
      target: { value: "a" },
    });
    fireEvent.click(screen.getByTestId("inbox-rule-create-button"));
    expect(screen.getByTestId("inbox-rule-create-error")).toBeTruthy();
    expect(mCreate).not.toHaveBeenCalled();

    // Valid prefix creates rule and prepends it to the list.
    fireEvent.change(screen.getByTestId("inbox-rule-pattern"), {
      target: { value: "DMARC@" },
    });
    fireEvent.change(screen.getByTestId("inbox-rule-note"), {
      target: { value: "DMARC reports" },
    });
    fireEvent.click(screen.getByTestId("inbox-rule-create-button"));

    await waitFor(() =>
      expect(mCreate).toHaveBeenCalledWith({
        pattern: "dmarc@",
        matchType: "prefix",
        action: "auto_read",
        note: "DMARC reports",
      }),
    );

    const rows = await screen.findAllByTestId("inbox-rule-row");
    expect(rows).toHaveLength(1);
    expect(rows[0].getAttribute("data-rule-pattern")).toBe("dmarc@");
  });

  it("updates rule action inline and reverts on server error", async () => {
    const initial = rule({
      id: "r1",
      pattern: "no-reply@",
      matchType: "prefix",
      action: "auto_read",
    });
    mFetch.mockResolvedValueOnce([initial]);
    mUpdate.mockRejectedValueOnce(new Error("Server busy"));

    render(<InboxRulesSection />);
    const row = await screen.findByTestId("inbox-rule-row");
    const select = within(row).getByTestId(
      "inbox-rule-row-action",
    ) as HTMLSelectElement;

    fireEvent.change(select, { target: { value: "drop" } });
    await waitFor(() =>
      expect(
        screen.getByTestId("inbox-rule-action-error").textContent,
      ).toContain("Server busy"),
    );
    expect(select.value).toBe("auto_read");

    mUpdate.mockResolvedValueOnce({ ...initial, action: "drop" });
    fireEvent.change(select, { target: { value: "drop" } });
    await waitFor(() => expect(select.value).toBe("drop"));
  });

  it("removes a rule only after inline confirmation", async () => {
    mFetch.mockResolvedValueOnce([
      rule({ id: "r1", pattern: "test-", matchType: "prefix", action: "drop" }),
    ]);
    mDelete.mockResolvedValueOnce({ deleted: true });

    render(<InboxRulesSection />);
    const row = await screen.findByTestId("inbox-rule-row");

    fireEvent.click(within(row).getByTestId("inbox-rule-delete-button"));
    expect(mDelete).not.toHaveBeenCalled();

    fireEvent.click(within(row).getByTestId("inbox-rule-confirm-delete"));
    await waitFor(() => expect(mDelete).toHaveBeenCalledWith("r1"));
    await waitFor(() =>
      expect(screen.getByTestId("inbox-rules-empty")).toBeTruthy(),
    );
  });
});
