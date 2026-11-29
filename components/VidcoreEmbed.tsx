export default function VidcoreEmbed({ src, title }: { src: string; title: string }) {
  return (
    <div className="relative w-full aspect-video overflow-hidden rounded-xl bg-black">
      <iframe
        src={src}
        title={title}
        referrerPolicy="no-referrer"
        className="absolute inset-0 size-full border-0"
        allowFullScreen
        allow="autoplay; fullscreen; encrypted-media; picture-in-picture"
      />
    </div>
  );
}
