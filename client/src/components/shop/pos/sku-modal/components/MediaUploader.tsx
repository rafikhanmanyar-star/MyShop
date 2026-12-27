import React from 'react';
import { SkuCard } from './SkuCard';
import { ICONS } from '../../../../../constants';

interface Props {
    imagePreview: string | null;
    onImageSelect: (file: File) => void;
}

export function MediaUploader({ imagePreview, onImageSelect }: Props) {
    const [error, setError] = React.useState('');
    const select = (files: FileList | null) => {
        if (!files?.length) return;
        if (files.length !== 1 || !files[0].type.startsWith('image/')) {
            setError('Choose one image. Video and PDF attachments are unavailable.');
            return;
        }
        setError('');
        onImageSelect(files[0]);
    };
    return (
        <SkuCard id="section-media" title="Media" subtitle="One primary product image">
            <div
                onDragOver={(e) => e.preventDefault()}
                onDrop={(e) => {
                    e.preventDefault();
                    select(e.dataTransfer.files);
                }}
                className="rounded-2xl border-2 border-dashed border-slate-200 bg-slate-50/50 p-8 text-center transition-colors hover:border-violet-300"
            >
                {imagePreview ? (
                    <img
                        src={imagePreview}
                        alt=""
                        className="mx-auto max-h-40 rounded-xl object-contain"
                    />
                ) : (
                    <div className="text-slate-400">
                        {React.cloneElement(ICONS.image as React.ReactElement, { size: 40 })}
                        <p className="mt-2 text-sm font-medium">Drag one image here</p>
                    </div>
                )}
                <input
                    type="file"
                    accept="image/*"
                    className="hidden"
                    id="sku-media-gallery"
                    onChange={(e) => {
                        select(e.target.files);
                        e.target.value = '';
                    }}
                />
                {error && <p role="alert">{error}</p>}
                <label
                    htmlFor="sku-media-gallery"
                    className="mt-4 inline-flex cursor-pointer items-center gap-2 rounded-xl bg-violet-600 px-4 py-2 text-sm font-medium text-white hover:bg-violet-700"
                >
                    {React.cloneElement(ICONS.upload as React.ReactElement, { size: 16 })}
                    Add media
                </label>
                <p className="mt-3 text-xs text-slate-400">
                    Video and PDF attachments are unavailable. Primary image syncs to catalog.
                </p>
            </div>
        </SkuCard>
    );
}
