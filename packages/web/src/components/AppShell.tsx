'use client';

import type { FC, ReactNode } from 'react';
import { PdlAppHost } from '@/pdl/PdlAppHost';

/** Desktop shell only. Mobile uses the independent static /pocket/ shell. */
export const AppShell: FC<{ children: ReactNode }> = () => <PdlAppHost />;
