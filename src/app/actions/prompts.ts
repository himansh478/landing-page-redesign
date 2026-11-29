'use server';

import { createHmac, timingSafeEqual } from 'node:crypto';
import { revalidatePath } from 'next/cache';
import { supabaseAdmin } from '@/lib/supabase-admin';
import { checkAdminAuth } from './auth';
import type { PromptItem, PromptKind } from '@/types/prompts';

async function requireAdmin() {
  const ok = await checkAdminAuth();
  if (!ok) throw new Error('Unauthorized');
}

type PromptRow = {
  id: string;
  kind: PromptKind;
  title: string;
  prompt: string;
  access_code?: string | null;
  uploads: string[] | null;
  media_type: 'image' | 'video';
  media_url: string;
  media_public_id: string | null;
  poster_url: string | null;
  width: number | null;
  height: number | null;
  published: boolean;
  sort_order: number;
  created_at: string;
};

const toItem = (r: PromptRow, includeSecretCode = false): PromptItem => {
  const isLocked = !!(r.access_code && r.access_code.trim().length > 0);
  return {
    id: r.id,
    kind: r.kind,
    title: r.title,
    prompt: !includeSecretCode && isLocked ? '' : r.prompt,
    accessCode: includeSecretCode ? (r.access_code ?? undefined) : undefined,
    isLocked,
    uploads: r.uploads ?? [],
    media: {
      type: r.media_type,
      src: r.media_url,
      poster: r.poster_url ?? undefined,
      alt: r.title,
      width: r.width ?? 1024,
      height: r.height ?? 1536,
    },
    published: r.published,
  };
};

const pagePath = (kind: PromptKind) => (kind === 'photo' ? '/photo-prompts' : '/video-prompts');

// ───────────── PUBLIC ─────────────

// Returns [] if the table doesn't exist yet, so the pages still render.
export async function getPublishedPrompts(kind: PromptKind): Promise<PromptItem[]> {
  const { data, error } = await supabaseAdmin
    .from('prompts')
    .select('*')
    .eq('kind', kind)
    .eq('published', true)
    .order('sort_order', { ascending: true })
    .order('created_at', { ascending: false });
  if (error || !data) return [];
  return (data as PromptRow[]).map((r) => toItem(r, false));
}

function codesMatch(a: string, b: string): boolean {
  const digest = (text: string) => createHmac('sha256', 'prompt-code').update(text).digest();
  return timingSafeEqual(digest(a), digest(b));
}

export async function verifyPromptCode(id: string, code: string): Promise<{ success: boolean; prompt?: string; error?: string }> {
  if (!id || typeof id !== 'string') {
    return { success: false, error: 'Invalid prompt.' };
  }

  const { data, error } = await supabaseAdmin
    .from('prompts')
    .select('id, prompt, access_code')
    .eq('id', id)
    .eq('published', true)
    .maybeSingle();

  if (error || !data) {
    return { success: false, error: 'Prompt not found.' };
  }

  const expected = (data.access_code || '').trim();
  const entered = (code || '').trim();

  if (!expected) {
    return { success: true, prompt: data.prompt };
  }

  if (entered && codesMatch(entered, expected)) {
    return { success: true, prompt: data.prompt };
  }

  return { success: false, error: 'Incorrect code. Please enter the correct code.' };
}


// ───────────── ADMIN ─────────────

export async function listPromptsAdmin(): Promise<{ items: PromptItem[]; error?: string }> {
  await requireAdmin();
  const { data, error } = await supabaseAdmin
    .from('prompts')
    .select('*')
    .order('created_at', { ascending: false });
  if (error) return { items: [], error: error.message };
  return { items: (data as PromptRow[]).map((r) => toItem(r, true)) };
}

function isValidHttpUrl(value: string): boolean {
  try {
    const u = new URL(value);
    return u.protocol === 'https:' || u.protocol === 'http:';
  } catch {
    return false;
  }
}

export async function createPrompt(input: {
  kind: PromptKind;
  title: string;
  prompt: string;
  accessCode?: string;
  uploads: string[];
  mediaType: 'image' | 'video';
  mediaUrl: string;
  mediaPublicId?: string;
  posterUrl?: string;
  width?: number;
  height?: number;
}): Promise<{ success: boolean; error?: string }> {
  await requireAdmin();
  const title = input.title.trim();
  const prompt = input.prompt.trim();
  const mediaUrl = input.mediaUrl.trim();
  const posterUrl = input.posterUrl?.trim() || undefined;
  const accessCode = (input.accessCode || '').trim();
  if (!title || !prompt || !mediaUrl) return { success: false, error: 'Title, prompt and media are required.' };
  if (!['photo', 'video'].includes(input.kind)) return { success: false, error: 'Invalid prompt type.' };
  if (!isValidHttpUrl(mediaUrl)) return { success: false, error: 'Media URL must be a valid https:// or http:// link.' };
  if (posterUrl && !isValidHttpUrl(posterUrl)) return { success: false, error: 'Poster URL must be a valid https:// or http:// link.' };

  const insertPayload: Record<string, unknown> = {
    kind: input.kind,
    title,
    prompt,
    uploads: input.uploads.map((u) => u.trim()).filter(Boolean),
    media_type: input.mediaType,
    media_url: mediaUrl,
    media_public_id: input.mediaPublicId ?? null,
    poster_url: posterUrl ?? null,
    width: input.width ?? null,
    height: input.height ?? null,
    published: true,
  };

  if (accessCode) {
    insertPayload.access_code = accessCode;
  }

  let { error } = await supabaseAdmin.from('prompts').insert(insertPayload);

  // Only fall back if no accessCode was requested; never silently publish a locked prompt unlocked.
  if (error && error.message?.includes('access_code') && !accessCode) {
    delete insertPayload.access_code;
    const retry = await supabaseAdmin.from('prompts').insert(insertPayload);
    error = retry.error;
  }

  if (error) return { success: false, error: error.message };
  revalidatePath(pagePath(input.kind));
  return { success: true };
}

export async function setPromptPublished(id: string, kind: PromptKind, published: boolean) {
  await requireAdmin();
  const { error } = await supabaseAdmin.from('prompts').update({ published }).eq('id', id);
  if (error) throw new Error(error.message);
  revalidatePath(pagePath(kind));
}

export async function deletePrompt(id: string, kind: PromptKind) {
  await requireAdmin();
  const { error } = await supabaseAdmin.from('prompts').delete().eq('id', id);
  if (error) throw new Error(error.message);
  revalidatePath(pagePath(kind));
}
