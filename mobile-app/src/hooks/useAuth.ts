import React from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";

// Module scope on purpose: this must survive the hook's component unmounting
// and remounting, which is precisely what the login loop did.
let tokenIssuedAt = 0;
const GRACE_MS = 15000;
import { apiRequest } from "../lib/queryClient";
import { authAPI } from "../lib/api";
import auth from "@react-native-firebase/auth";
import * as SecureStore from "../lib/storage";
import type { User } from "../types/schema"; // We will create this

type AuthUserResponse = {
    success: boolean;
    user: User;
};

export function useAuth() {
    const queryClient = useQueryClient();
    const [hasToken, setHasToken] = React.useState(false);

    React.useEffect(() => {
        const checkToken = async () => {
            const token = await SecureStore.getItemAsync('token');
            const accToken = await SecureStore.getItemAsync('accessToken');
            if (token || accToken) {
                setHasToken(true);
            }
        };
        checkToken();
    }, []);

    const clearTokens = async () => {
        await SecureStore.deleteItemAsync('token');
        await SecureStore.deleteItemAsync('accessToken');
        await SecureStore.deleteItemAsync('refreshToken');
        setHasToken(false);
    };

    const { data: authResponse, isLoading, error } = useQuery<AuthUserResponse | null>({
        queryKey: ["/api/auth/user"],
        queryFn: async () => {
            const token = await SecureStore.getItemAsync('token') || await SecureStore.getItemAsync('accessToken');
            if (!token) return null;

            try {
                const response = await apiRequest({ url: '/api/auth/user', method: 'GET' });
                const data = await response.json();
                return data as AuthUserResponse;
            } catch (error: any) {
                if (error.message.includes('401')) {
                    return null;
                }
                throw error;
            }
        },
        retry: false,
        staleTime: 5 * 60 * 1000,
    });

    React.useEffect(() => {
        const handleAuthError = async () => {
            const token = await SecureStore.getItemAsync('token');
            if (token && !authResponse && !isLoading && error) {
                // A token minted seconds ago is not a stale token. The first
                // /api/auth/user after sign-up can lose a race with the row
                // being created and come back 401 "User not found"; clearing
                // on that sent the navigator back to Login, which remounted it,
                // which signed in again — a login loop that fired dozens of
                // times a second until the race happened to resolve.
                if (Date.now() - tokenIssuedAt < GRACE_MS) return;

                const errMsg = error.message || "";
                if (errMsg.includes('401') || errMsg.includes('403') || errMsg.includes('Unauthorized')) {
                    await clearTokens();
                    queryClient.invalidateQueries({ queryKey: ["/api/auth/user"] });
                }
            }
        };
        handleAuthError();
    }, [error]);

    const loginMutation = useMutation({
        mutationFn: async ({ phone, otp }: { phone: string; otp: string }) => {
            return await authAPI.verifyOTP(phone, otp);
        },
        onSuccess: async (data: any) => {
            if (data.success) {
                // Handle token from our own backend: { success, data: { accessToken, user } }
                const tokenToSet =
                    data.data?.accessToken ||
                    data.data?.tokens?.accessToken ||
                    data.data?.token ||
                    data.accessToken ||
                    data.token ||
                    null;

                if (tokenToSet) {
                    await SecureStore.setItemAsync('token', tokenToSet);
                    await SecureStore.setItemAsync('accessToken', tokenToSet);
                    // Stamped for the same reason as the Firebase path below:
                    // the first /api/auth/user after a brand-new sign-up can
                    // lose a race with the row being created and come back 401.
                    // Without this the handler above treats a seconds-old token
                    // as stale, clears it, and the navigator bounces back to
                    // Login, which logs in again. This is the ordinary login
                    // path now, so the stamp has to be here.
                    tokenIssuedAt = Date.now();
                    setHasToken(true);
                    queryClient.invalidateQueries({ queryKey: ["/api/auth/user"] });
                }
            }
        },
    });

    const sendOtpMutation = useMutation({
        mutationFn: async ({ phone }: { phone: string }) => {
            return await authAPI.sendOTP(phone);
        },
    });

    // Firebase phone-auth: exchange a verified Firebase ID token for our JWT.
    const firebaseLoginMutation = useMutation({
        mutationFn: async ({ idToken }: { idToken: string }) => {
            return await authAPI.firebaseLogin(idToken);
        },
        onSuccess: async (data: any) => {
            if (data.success) {
                const tokenToSet =
                    data.data?.accessToken ||
                    data.data?.token ||
                    data.accessToken ||
                    data.token ||
                    null;
                if (tokenToSet) {
                    await SecureStore.setItemAsync('token', tokenToSet);
                    await SecureStore.setItemAsync('accessToken', tokenToSet);
                    tokenIssuedAt = Date.now();
                    setHasToken(true);
                    queryClient.invalidateQueries({ queryKey: ["/api/auth/user"] });
                }
            }
        },
    });

    const logout = async () => {
        try {
            await authAPI.logout();
        } catch (e) { }
        // Also clear the Firebase session so a stale phone-auth user can't
        // silently re-authenticate on the next visit to the login screen.
        try {
            if (auth().currentUser) await auth().signOut();
        } catch (e) { }
        await clearTokens();
        queryClient.setQueryData(["/api/auth/user"], null);
        queryClient.clear();
    };

    const user = authResponse?.user;

    return {
        user,
        isLoading: hasToken && isLoading && !authResponse,
        isAuthenticated: !!user,
        login: loginMutation.mutateAsync,
        sendOtp: sendOtpMutation.mutateAsync,
        firebaseLogin: firebaseLoginMutation.mutateAsync,
        logout,
        loginError: loginMutation.error,
        otpError: sendOtpMutation.error,
        isLoginLoading: loginMutation.isPending || firebaseLoginMutation.isPending,
        isOtpLoading: sendOtpMutation.isPending,
    };
}
