import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { WebhookSection } from "@/pages/ApiKeysPage";
import { fetchWebhookConfig, saveWebhookConfig, testWebhook } from "@/lib/api";

vi.mock("@/lib/api", () => ({
  fetchApiKeyStatus: vi.fn(),
  rotateApiKey: vi.fn(),
  revokeApiKey: vi.fn(),
  fetchWebhookConfig: vi.fn(),
  saveWebhookConfig: vi.fn(),
  testWebhook: vi.fn(),
}));

const mFetch = vi.mocked(fetchWebhookConfig);
const mSave = vi.mocked(saveWebhookConfig);
const mTest = vi.mocked(testWebhook);

describe("WebhookSection", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("loads flags, saves URL + bearerToken, preserves bearerToken when omitted, and clears it explicitly", async () => {
    mFetch.mockResolvedValueOnce({
      url: "https://hooks.example.com/trigger/",
      hasSecret: true,
      hasBearerToken: false,
    });
    mSave.mockResolvedValueOnce({
      url: "https://hooks.example.com/trigger/",
      hasSecret: true,
      hasBearerToken: true,
    });

    render(<WebhookSection />);

    const urlInput = (await screen.findByLabelText(
      /URL de destino|Destination URL/i,
    )) as HTMLInputElement;
    await waitFor(() =>
      expect(urlInput.value).toBe("https://hooks.example.com/trigger/"),
    );

    const bearerInput = screen.getByLabelText(
      /Token Bearer \(opcional\)|Bearer token \(optional\)/i,
    ) as HTMLInputElement;
    fireEvent.change(bearerInput, { target: { value: "  tok_abc_123  " } });
    fireEvent.click(screen.getByRole("button", { name: /^Salvar$|^Save$/i }));

    await waitFor(() =>
      expect(mSave).toHaveBeenCalledWith({
        url: "https://hooks.example.com/trigger/",
        bearerToken: "tok_abc_123",
      }),
    );
    await waitFor(() => expect(bearerInput.value).toBe(""));
    expect(
      screen.getByRole("button", {
        name: /Apagar token Bearer|Delete Bearer token/i,
      }),
    ).toBeTruthy();

    // Updating only URL omits secret and bearerToken so existing credentials stay intact
    mSave.mockResolvedValueOnce({
      url: "https://hooks2.example.com/trigger/",
      hasSecret: true,
      hasBearerToken: true,
    });
    fireEvent.change(urlInput, {
      target: { value: "https://hooks2.example.com/trigger/" },
    });
    fireEvent.click(screen.getByRole("button", { name: /^Salvar$|^Save$/i }));
    await waitFor(() =>
      expect(mSave).toHaveBeenLastCalledWith({
        url: "https://hooks2.example.com/trigger/",
      }),
    );

    // Explicit clear sends bearerToken: null without touching secret
    mSave.mockResolvedValueOnce({
      url: "https://hooks2.example.com/trigger/",
      hasSecret: true,
      hasBearerToken: false,
    });
    fireEvent.click(
      screen.getByRole("button", {
        name: /Apagar token Bearer|Delete Bearer token/i,
      }),
    );
    await waitFor(() =>
      expect(mSave).toHaveBeenLastCalledWith({
        url: "https://hooks2.example.com/trigger/",
        bearerToken: null,
      }),
    );
    await waitFor(() =>
      expect(
        screen.queryByRole("button", {
          name: /Apagar token Bearer|Delete Bearer token/i,
        }),
      ).toBeNull(),
    );
  });

  it("reports HTTP 202 test delivery success", async () => {
    mFetch.mockResolvedValueOnce({
      url: "https://hooks.example.com/trigger/",
      hasSecret: false,
      hasBearerToken: true,
    });
    mTest.mockResolvedValueOnce({ ok: true, status: 202 });

    render(<WebhookSection />);
    await waitFor(() =>
      expect(
        (
          screen.getByLabelText(
            /URL de destino|Destination URL/i,
          ) as HTMLInputElement
        ).value,
      ).toBe("https://hooks.example.com/trigger/"),
    );

    fireEvent.click(
      screen.getByRole("button", { name: /Mandar teste|Send test/i }),
    );
    await waitFor(() => expect(screen.getByText(/HTTP 202/)).toBeTruthy());
  });
});
