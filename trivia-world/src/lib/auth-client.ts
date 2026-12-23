'use client';

import { createAuthClient } from 'better-auth/react';

// Auth requests hit same-origin Vercel Functions; session cookies stay first-party.
export const authClient = createAuthClient();
