/**
 * Shim for `next/image` → plain <img>. Strips Next-only optimization props.
 */
import type { ImgHTMLAttributes } from "react";

type StaticImport = { src: string; height?: number; width?: number };

interface NextImageProps extends Omit<ImgHTMLAttributes<HTMLImageElement>, "src"> {
  src: string | StaticImport;
  alt?: string;
  // Next-only props we accept and ignore:
  priority?: boolean;
  fill?: boolean;
  quality?: number;
  placeholder?: string;
  loader?: unknown;
  unoptimized?: boolean;
}

export default function Image({
  src,
  alt = "",
  priority,
  fill,
  quality,
  placeholder,
  loader,
  unoptimized,
  style,
  ...rest
}: NextImageProps) {
  void priority; void quality; void placeholder; void loader; void unoptimized;
  const resolved = typeof src === "string" ? src : src.src;
  const fillStyle = fill
    ? { position: "absolute" as const, inset: 0, width: "100%", height: "100%", objectFit: "cover" as const }
    : undefined;
  return <img src={resolved} alt={alt} style={{ ...fillStyle, ...style }} {...rest} />;
}
