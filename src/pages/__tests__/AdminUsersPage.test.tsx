import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, waitFor, fireEvent } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import AdminUsersPage from "@/pages/AdminUsersPage";
import {
  fetchUsers,
  fetchInvites,
  createInvite,
  createUser,
  revokeInvite,
  type User,
  type Invite,
} from "@/lib/api";

const MOCK_SESSION = {
  data: {
    user: {
      id: "admin-1",
      name: "Admin",
      email: "admin@example.com",
      role: "admin",
    },
  },
};

vi.mock("@/lib/auth-client", () => ({
  useSession: () => MOCK_SESSION,
}));

vi.mock("@/lib/api", () => ({
  fetchUsers: vi.fn(),
  fetchInvites: vi.fn(),
  createInvite: vi.fn(),
  createUser: vi.fn(),
  updateUserRole: vi.fn(),
  deleteUser: vi.fn(),
  revokeInvite: vi.fn(),
}));

const mFetchUsers = vi.mocked(fetchUsers);
const mFetchInvites = vi.mocked(fetchInvites);
const mCreateInvite = vi.mocked(createInvite);
const mCreateUser = vi.mocked(createUser);
const mRevokeInvite = vi.mocked(revokeInvite);

const ADMIN_USER: User = {
  id: "admin-1",
  name: "Admin",
  email: "admin@example.com",
  role: "admin",
  createdAt: 1_700_000_000,
  hasPasskey: true,
};

const NEVER_EXPIRES_INVITE: Invite = {
  id: "inv-perm",
  token: "tok-perm-123",
  role: "member",
  email: "forever@example.com",
  expiresAt: null,
  usedBy: null,
  usedAt: null,
  createdBy: "admin-1",
  createdAt: 1_700_000_000,
};

function renderPage() {
  return render(
    <MemoryRouter>
      <AdminUsersPage />
    </MemoryRouter>,
  );
}

beforeEach(() => {
  mFetchUsers.mockReset().mockResolvedValue([ADMIN_USER]);
  mFetchInvites.mockReset().mockResolvedValue([NEVER_EXPIRES_INVITE]);
  mCreateInvite.mockReset();
  mCreateUser.mockReset();
  mRevokeInvite.mockReset();
});

describe("AdminUsersPage", () => {
  it("renders non-expiring invites as open without expiration date", async () => {
    renderPage();

    await waitFor(() => {
      expect(screen.getByText("forever@example.com")).toBeTruthy();
    });
    expect(screen.getByText(/sem validade|no expiration/i)).toBeTruthy();
  });

  it("creates a non-expiring invite by default (expiresInDays: null)", async () => {
    mCreateInvite.mockResolvedValue({
      ...NEVER_EXPIRES_INVITE,
      id: "inv-new",
      token: "tok-new-456",
      email: null,
    });

    renderPage();
    await waitFor(() => {
      expect(screen.getByText("Admin")).toBeTruthy();
    });

    fireEvent.click(screen.getByRole("button", { name: /convidar|invite/i }));

    // Default expiration mode is no-expiry and the days input is hidden.
    expect(screen.queryByLabelText(/vale por|valid for/i)).toBeNull();

    fireEvent.click(
      screen.getByRole("button", { name: /criar convite|create invite/i }),
    );

    await waitFor(() => {
      expect(mCreateInvite).toHaveBeenCalledWith({
        role: "member",
        email: undefined,
        expiresInDays: null,
      });
    });

    expect(
      await screen.findByText(
        /não expira até ser usado ou revogado|does not expire until used or revoked/i,
      ),
    ).toBeTruthy();
  });

  it("still allows creating an invite with a day expiration", async () => {
    mCreateInvite.mockResolvedValue({
      ...NEVER_EXPIRES_INVITE,
      id: "inv-timed",
      token: "tok-timed-789",
      expiresAt: Math.floor(Date.now() / 1000) + 10 * 86400,
    });

    renderPage();
    await waitFor(() => {
      expect(screen.getByText("Admin")).toBeTruthy();
    });

    fireEvent.click(screen.getByRole("button", { name: /convidar|invite/i }));
    fireEvent.click(
      screen.getByRole("button", { name: /^(com prazo|expires)/i }),
    );

    const daysInput = screen.getByLabelText(/vale por|valid for/i);
    fireEvent.change(daysInput, { target: { value: "10" } });
    fireEvent.click(
      screen.getByRole("button", { name: /criar convite|create invite/i }),
    );

    await waitFor(() => {
      expect(mCreateInvite).toHaveBeenCalledWith({
        role: "member",
        email: undefined,
        expiresInDays: 10,
      });
    });
  });

  it("creates a user directly from the Add user dialog", async () => {
    mCreateUser.mockResolvedValue({
      id: "user-2",
      name: "Ana Costa",
      email: "ana@example.com",
      role: "admin",
      createdAt: 1_700_000_100,
      hasPasskey: false,
    });

    renderPage();
    await waitFor(() => {
      expect(screen.getByText("Admin")).toBeTruthy();
    });

    fireEvent.click(
      screen.getByRole("button", { name: /adicionar usuário|add user/i }),
    );

    fireEvent.click(
      screen.getByRole("button", { name: /administrador|administrator/i }),
    );
    fireEvent.change(screen.getByLabelText(/^(nome|name)$/i), {
      target: { value: "Ana Costa" },
    });
    fireEvent.change(screen.getByLabelText(/^(e-mail|email)$/i), {
      target: { value: "ana@example.com" },
    });
    fireEvent.change(screen.getByLabelText(/^(senha|password)$/i), {
      target: { value: "senha-forte-123" },
    });

    const submitButtons = screen.getAllByRole("button", {
      name: /adicionar usuário|add user/i,
    });
    fireEvent.click(submitButtons[submitButtons.length - 1]);

    await waitFor(() => {
      expect(mCreateUser).toHaveBeenCalledWith({
        name: "Ana Costa",
        email: "ana@example.com",
        password: "senha-forte-123",
        role: "admin",
      });
    });
  });

  it("surfaces server error when direct user creation fails", async () => {
    mCreateUser.mockRejectedValue(new Error("User already exists."));

    renderPage();
    await waitFor(() => {
      expect(screen.getByText("Admin")).toBeTruthy();
    });

    fireEvent.click(
      screen.getByRole("button", { name: /adicionar usuário|add user/i }),
    );
    fireEvent.change(screen.getByLabelText(/^(nome|name)$/i), {
      target: { value: "Dup" },
    });
    fireEvent.change(screen.getByLabelText(/^(e-mail|email)$/i), {
      target: { value: "admin@example.com" },
    });
    fireEvent.change(screen.getByLabelText(/^(senha|password)$/i), {
      target: { value: "senha-forte-123" },
    });

    const submitButtons = screen.getAllByRole("button", {
      name: /adicionar usuário|add user/i,
    });
    fireEvent.click(submitButtons[submitButtons.length - 1]);

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("User already exists.");
  });

  it("renders a claimed or deleted-user invite (usedAt set, usedBy null) as accepted", async () => {
    mFetchInvites.mockResolvedValue([
      {
        ...NEVER_EXPIRES_INVITE,
        id: "inv-claimed",
        email: "claimed@example.com",
        usedBy: null,
        usedAt: 1_700_000_500,
      },
    ]);

    renderPage();

    await waitFor(() => {
      expect(screen.getByText("claimed@example.com")).toBeTruthy();
    });
    expect(screen.getByText(/^(aceito|accepted)$/i)).toBeTruthy();
    expect(screen.queryByText(/^(aberto|open)$/i)).toBeNull();
    expect(
      screen.queryByRole("button", { name: /mais ações|more actions/i }),
    ).toBeNull();
  });

  it("shows an error alert and refreshes invites when revoke returns 409", async () => {
    const confirmSpy = vi.spyOn(window, "confirm").mockReturnValue(true);
    mFetchInvites
      .mockResolvedValueOnce([NEVER_EXPIRES_INVITE])
      .mockResolvedValueOnce([
        {
          ...NEVER_EXPIRES_INVITE,
          usedAt: 1_700_000_500,
        },
      ]);
    mRevokeInvite.mockRejectedValue(
      new Error("Invitation acceptance already in progress"),
    );

    try {
      renderPage();
      await waitFor(() => {
        expect(screen.getByText("forever@example.com")).toBeTruthy();
      });

      const menuTrigger = screen.getByRole("button", {
        name: /mais ações|more actions/i,
      });
      fireEvent.keyDown(menuTrigger, { key: "Enter" });

      const revokeItem = await screen.findByRole("menuitem", {
        name: /revogar convite|revoke invite/i,
      });
      fireEvent.click(revokeItem);

      const alert = await screen.findByRole("alert");
      expect(alert.textContent).toContain(
        "Invitation acceptance already in progress",
      );
      await waitFor(() => {
        expect(mFetchInvites).toHaveBeenCalledTimes(2);
      });
      expect(screen.getByText(/^(aceito|accepted)$/i)).toBeTruthy();
    } finally {
      confirmSpy.mockRestore();
    }
  });
});
