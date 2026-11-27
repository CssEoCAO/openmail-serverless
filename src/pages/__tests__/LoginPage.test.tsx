import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, waitFor, fireEvent } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import LoginPage from "@/pages/LoginPage";

let mockBranding = {
  passkeyRequired: true,
  brandName: "OpenMail Serverless",
  webmcpEnabled: true,
  loaded: true,
  refresh: async () => {},
};

vi.mock("@/lib/branding", () => ({
  useBranding: () => mockBranding,
}));

vi.mock("@/lib/auth-client", () => ({
  authClient: {
    signIn: {
      passkey: vi.fn(),
      email: vi.fn(),
    },
  },
}));

function renderLogin() {
  return render(
    <MemoryRouter initialEntries={["/login"]}>
      <LoginPage />
    </MemoryRouter>,
  );
}

describe("LoginPage", () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    mockBranding = {
      passkeyRequired: true,
      brandName: "OpenMail Serverless",
      webmcpEnabled: true,
      loaded: true,
      refresh: async () => {},
    };
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ setupRequired: false }),
    }) as unknown as typeof fetch;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("opens directly in password mode when passkeys are optional", async () => {
    mockBranding = { ...mockBranding, passkeyRequired: false, loaded: true };

    renderLogin();

    expect(await screen.findByLabelText(/^(e-mail|email)$/i)).toBeTruthy();
    expect(screen.getByLabelText(/^(senha|password)$/i)).toBeTruthy();

    // Passkey sign-in remains reachable in one click.
    fireEvent.click(
      screen.getByRole("button", {
        name: /entrar com passkey|sign in with a passkey/i,
      }),
    );
    await waitFor(() => {
      expect(screen.queryByLabelText(/^(senha|password)$/i)).toBeNull();
    });
    expect(
      screen.getByRole("button", {
        name: /entrar com e-mail e senha|sign in with email and password/i,
      }),
    ).toBeTruthy();
  });

  it("opens in passkey mode by default when passkeys are required", async () => {
    mockBranding = { ...mockBranding, passkeyRequired: true, loaded: true };

    renderLogin();

    expect(
      await screen.findByRole("button", {
        name: /entrar com e-mail e senha|sign in with email and password/i,
      }),
    ).toBeTruthy();
    expect(screen.queryByLabelText(/^(senha|password)$/i)).toBeNull();
  });

  it("waits for branding config before choosing the initial mode", async () => {
    mockBranding = { ...mockBranding, passkeyRequired: true, loaded: false };

    renderLogin();

    await waitFor(() => {
      expect(globalThis.fetch).toHaveBeenCalledWith("/api/setup/status");
    });
    expect(screen.getByText(/carregando|loading/i)).toBeTruthy();
    expect(screen.queryByLabelText(/^(e-mail|email)$/i)).toBeNull();
  });
});
