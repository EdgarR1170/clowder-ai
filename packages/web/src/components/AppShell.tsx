'use client';

import type { FC, ReactNode } from 'react';
import { PdlAppHost } from '@/pdl/PdlAppHost';
import { MobilePwaBridge } from './mobile/MobilePwaBridge';

export const AppShell: FC<{ children: ReactNode }> = () => (
  <>
    <PdlAppHost />
    <MobilePwaBridge />
  </>
);
