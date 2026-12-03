'use client';

import Link from 'next/link';
import type { ReactNode } from 'react';
import type { ComicVolumeSummary } from '@shelvarr/types';
import { BookIcon, CheckIcon, ClockIcon, LoadingSpinner } from '@/components/ui/Icons';
import { BookCover } from '@/components/ui/BookCover';

/**
 * A volume, plus whether the reader has finished every issue of it and how
 * many of its downloads are still on their way.
 */
export type ComicVolumeCardData = ComicVolumeSummary & {
  read?: boolean;
  queued?: number;
  downloading?: number;
};

interface ComicGridProps {
  volumes: ComicVolumeCardData[];
}

export function ComicGrid({ volumes }: ComicGridProps) {
  return (
    <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5 2xl:grid-cols-7 3xl:grid-cols-7 gap-4">
      {volumes.map((volume) => (
        <ComicCard key={volume.id} volume={volume} />
      ))}
    </div>
  );
}

interface ComicCardProps {
  volume: ComicVolumeCardData;
  /** Optional badge shown at the bottom-left, e.g. resume point for in-progress comics. */
  progressLabel?: string;
  /** Controls laid over the cover — a shelf's own actions, e.g. taking a volume off it. */
  overlay?: ReactNode;
}

export function ComicCard({ volume, progressLabel, overlay }: ComicCardProps) {
  const title = volume.title;
  const subtitle = [volume.publisher, volume.year].filter(Boolean).join(' · ');
  const coverSrc = `/api/comics/${volume.id}/cover`;

  return (
    <Link href={`/comics/${volume.slug}`} className="book-cover-trigger group block">
      <BookCover variant="comic" src={coverSrc} title={title} author={subtitle} overlay={overlay}>
        {volume.read && (
          <div
            className="absolute top-2 left-2 bg-green-600 text-white rounded-full p-1 shadow-md ring-1 ring-black/20"
            title="Read"
          >
            <CheckIcon className="w-4 h-4" />
            <span className="sr-only">Read</span>
          </div>
        )}
        {volume.issue_count > 0 && (
          <div className="absolute top-2 right-2 bg-shelvarr-primary/90 text-white text-xs font-bold px-2 py-1 rounded">
            {volume.issues_downloaded}/{volume.issue_count}
          </div>
        )}
        {!!volume.downloading && (
          <div className="absolute bottom-2 right-2 flex items-center gap-1 bg-blue-600/90 text-white text-xs font-semibold px-2 py-1 rounded shadow-md ring-1 ring-black/20">
            <LoadingSpinner className="w-3 h-3 animate-spin" />
            {volume.downloading > 1 && volume.downloading}
            <span className="sr-only">
              {volume.downloading} download{volume.downloading === 1 ? '' : 's'} in flight
            </span>
          </div>
        )}
        {!volume.downloading && !!volume.queued && (
          <div className="absolute bottom-2 right-2 flex items-center gap-1 bg-slate-600/90 text-white text-xs font-semibold px-2 py-1 rounded shadow-md ring-1 ring-black/20">
            <ClockIcon className="w-3 h-3" />
            {volume.queued > 1 && volume.queued}
            <span className="sr-only">
              {volume.queued} download{volume.queued === 1 ? '' : 's'} queued
            </span>
          </div>
        )}
        {progressLabel && (
          <div className="absolute bottom-2 left-2 bg-black/70 text-white text-xs font-semibold px-2 py-1 rounded">
            {progressLabel}
          </div>
        )}
      </BookCover>
      <div className="pt-3">
        <h3 className="text-sm font-medium text-white line-clamp-2 group-hover:text-shelvarr-primary transition-colors">
          {title}
        </h3>
        {subtitle && (
          <p className="text-xs text-shelvarr-text-muted line-clamp-1 mt-0.5">{subtitle}</p>
        )}
        {volume.files_on_disk > 0 && (
          <p className="text-xs text-shelvarr-text-muted mt-0.5">
            {volume.files_on_disk} file{volume.files_on_disk === 1 ? '' : 's'}
          </p>
        )}
      </div>
    </Link>
  );
}

export function ComicEmptyState({ icon: Icon = BookIcon, children }: { icon?: React.ComponentType<{ className?: string }>; children: React.ReactNode }) {
  return (
    <div className="bg-shelvarr-surface border border-shelvarr-border rounded-lg p-8 text-center">
      <Icon className="w-12 h-12 mx-auto text-shelvarr-text-muted mb-4" />
      <p className="text-shelvarr-text-muted">{children}</p>
    </div>
  );
}
