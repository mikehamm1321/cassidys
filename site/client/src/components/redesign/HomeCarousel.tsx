import { useCallback, useEffect, useRef, useState, type CSSProperties, type FocusEvent } from "react";
import useEmblaCarousel from "embla-carousel-react";
import { ChevronLeft, ChevronRight } from "lucide-react";

export type HomeCarouselSlide = {
  image: string;
  alt: string;
  label?: string;
  width: number;
  height: number;
  title?: string;
  href?: string;
  imageStyle?: CSSProperties;
};

type HomeCarouselProps = {
  slides: HomeCarouselSlide[];
  label: string;
  className?: string;
};

export function HomeCarousel({ slides, label, className = "" }: HomeCarouselProps) {
  const [viewportRef, api] = useEmblaCarousel({ loop: true, align: "start", duration: 26 });
  const [selected, setSelected] = useState(0);
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const [inView, setInView] = useState(false);
  const [reducedMotion, setReducedMotion] = useState(false);
  const rootRef = useRef<HTMLElement | null>(null);

  const selectSlide = useCallback(() => {
    if (api) setSelected(api.selectedScrollSnap());
  }, [api]);

  useEffect(() => {
    if (!api) return;
    selectSlide();
    api.on("select", selectSlide);
    api.on("reInit", selectSlide);
    return () => {
      api.off("select", selectSlide);
      api.off("reInit", selectSlide);
    };
  }, [api, selectSlide]);

  useEffect(() => {
    const node = rootRef.current;
    if (!node || typeof IntersectionObserver === "undefined") {
      setInView(true);
      return;
    }
    const observer = new IntersectionObserver(([entry]) => setInView(entry.isIntersecting), { threshold: 0.15 });
    observer.observe(node);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    const query = window.matchMedia("(prefers-reduced-motion: reduce)");
    const update = () => setReducedMotion(query.matches);
    update();
    query.addEventListener?.("change", update);
    return () => query.removeEventListener?.("change", update);
  }, []);

  const isPaused = hovered || focused || !inView || reducedMotion;
  useEffect(() => {
    if (!api || isPaused || slides.length < 2) return;
    const timer = window.setInterval(() => api.scrollNext(), 6500);
    return () => window.clearInterval(timer);
  }, [api, isPaused, slides.length]);

  const handleBlur = (event: FocusEvent<HTMLElement>) => {
    if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setFocused(false);
  };

  return (
    <section
      ref={rootRef}
      className={`cp-home-carousel ${className}`}
      role="region"
      aria-roledescription="carousel"
      aria-label={label}
      tabIndex={0}
      onKeyDown={(event) => {
        if (event.key === "ArrowLeft") {
          event.preventDefault();
          api?.scrollPrev();
        } else if (event.key === "ArrowRight") {
          event.preventDefault();
          api?.scrollNext();
        }
      }}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      onFocusCapture={() => setFocused(true)}
      onBlurCapture={handleBlur}
    >
      <div className="cp-home-carousel__viewport" ref={viewportRef}>
        <div className="cp-home-carousel__track">
          {slides.map((slide, index) => {
            const content = (
              <>
                <img
                  src={slide.image}
                  alt={slide.alt}
                  width={slide.width}
                  height={slide.height}
                  loading={index === 0 ? "eager" : "lazy"}
                  decoding="async"
                  style={slide.imageStyle}
                />
                {slide.title && <figcaption><h3>{slide.title}</h3></figcaption>}
              </>
            );
            return (
              <div
                className="cp-home-carousel__slide"
                role="group"
                aria-roledescription="slide"
                aria-label={`${index + 1} of ${slides.length}`}
                key={`${slide.alt}-${index}`}
              >
                {slide.href ? (
                  <a href={slide.href} target="_blank" rel="noopener noreferrer" aria-label={`Shop ${slide.label ?? slide.alt}`}>
                    <figure>{content}</figure>
                  </a>
                ) : <figure>{content}</figure>}
              </div>
            );
          })}
        </div>
      </div>
      <div className="cp-home-carousel__controls">
        <div className="cp-home-carousel__arrows">
          <button type="button" onClick={() => api?.scrollPrev()} aria-label={`Previous ${label.toLowerCase()} slide`}>
            <ChevronLeft aria-hidden="true" />
          </button>
          <button type="button" onClick={() => api?.scrollNext()} aria-label={`Next ${label.toLowerCase()} slide`}>
            <ChevronRight aria-hidden="true" />
          </button>
        </div>
        <div className="cp-home-carousel__dots" aria-label="Choose a slide">
          {slides.map((slide, index) => (
            <button
              type="button"
              key={`${slide.image}-dot`}
              className={index === selected ? "is-active" : ""}
              aria-label={`Show ${slide.title ?? slide.label ?? slide.alt} slide`}
              aria-current={index === selected ? "true" : undefined}
              onClick={() => api?.scrollTo(index)}
            />
          ))}
        </div>
      </div>
    </section>
  );
}