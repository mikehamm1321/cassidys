import { useEffect, useState, type ReactNode } from "react";
import { Link, useLocation } from "wouter";
import { HOURS_ROWS } from "./hours";
import { useOpenStatus } from "./useOpenStatus";
import {
  ClockIcon,
  FacebookIcon,
  InstagramIcon,
  PhoneIcon,
  PinIcon,
  SliceIcon,
} from "./Icons";
import { ORDER_URL } from "@/lib/ordering";
import logoPath from "@assets/Untitled_design(5)_1787528438818.png";
import footerLogoPath from "@assets/Cassidys_logo_rgb_02.png";

const MAPS = "https://g.co/kgs/v9bqfdJ";
const PHONE = "tel:+18317242271";
const fallbackHours = "Sun-Thurs 11am-10pm · Fri-Sat 11am-11pm";

export default function SiteLayout({ children }: { children: ReactNode }) {
  const [path] = useLocation();
  const status = useOpenStatus();
  const [year, setYear] = useState(2026);
  const isHome = path === "/";
  const isMenu = path === "/menu" || path === "/full-menu";
  const isAbout = path === "/about";

  useEffect(() => setYear(new Date().getFullYear()), []);

  return (
    <>
      <a className="cp-skip" href="#main">Skip to content</a>
      <div className="cp-topbar">
        <div className="cp-wrap cp-topbar__inner">
          <p className="cp-status" data-cp-status="" data-state={status?.state}>
            <span className="cp-status__dot" aria-hidden="true" />
            <span className="cp-status__text" data-cp-status-text="">{status?.text ?? fallbackHours}</span>
          </p>
          <div className="cp-topbar__meta">
            <a className="cp-topbar__addr" href={MAPS} target="_blank" rel="noopener noreferrer">
              <PinIcon />1400 Freedom Blvd., Watsonville, CA
            </a>
            <a href={PHONE}><PhoneIcon />(831) 724-2271</a>
          </div>
        </div>
      </div>
      <header className="cp-header">
        <div className="cp-wrap cp-header__inner">
          <Link className="cp-brand" href="/">
            <img src={logoPath} alt="Cassidy's Pizzeria Logo" width="1000" height="1000" />
            <span className="cp-brand__tag">Best Pizza in Town</span>
          </Link>
          <nav className="cp-nav" aria-label="Main">
            <ul>
              <li><Link href="/" aria-current={isHome ? "page" : undefined}>Home</Link></li>
              <li><Link href="/menu" aria-current={isMenu ? "page" : undefined}>Menu</Link></li>
              <li><Link href="/about" aria-current={isAbout ? "page" : undefined}>About</Link></li>
              <li><a href="#contact">Contact</a></li>
            </ul>
          </nav>
          {ORDER_URL && (
            <a className="cp-btn cp-btn--mustard cp-btn--sm cp-header__order" href={ORDER_URL}>
              <SliceIcon />Order Online
            </a>
          )}
          <a className="cp-btn cp-btn--sauce cp-btn--sm cp-header__call" href={PHONE}>
            <PhoneIcon />(831) 724-2271
          </a>
        </div>
      </header>
      <main id="main">{children}</main>
      <VisitSection status={status} />
      <footer className="cp-footer cp-night">
        <div className="cp-wrap">
          <div className="cp-footer__grid">
            <img className="cp-footer__logo" src={footerLogoPath} alt="Cassidy's Pizza Logo" width="4186" height="3453" loading="lazy" />
            <div>
              <h3 className="cp-footer__name">Cassidy's Pizza</h3>
              <p className="cp-footer__tag">Best Pizza in Town</p>
              <p className="cp-footer__about">Serving authentic Italian cuisine with passion and tradition since 1975. Every pizza tells a story of family, heritage, and love for the craft.</p>
            </div>
            <nav className="cp-footer__nav" aria-label="Footer">
              <ul>
                <li><Link href="/">Home</Link></li>
                <li><Link href="/menu">Menu</Link></li>
                <li><Link href="/full-menu">Full Menu</Link></li>
                <li><Link href="/about">About</Link></li>
                <li><a href="#contact">Contact</a></li>
              </ul>
            </nav>
          </div>
          <div className="cp-footer__base">
            <p>© <span data-cp-year>{year}</span> <strong>Cassidy's Pizza</strong>. All rights reserved.</p>
            <p>Website by <a href="https://michaelhammillconsulting.com/" target="_blank" rel="noopener noreferrer">Michael Hammill Consulting</a></p>
          </div>
        </div>
      </footer>
      <nav className={ORDER_URL ? "cp-actionbar cp-actionbar--4" : "cp-actionbar"} aria-label="Quick actions">
        <a className="cp-actionbar__call" href={PHONE}><PhoneIcon />(831) 724-2271</a>
        {ORDER_URL && <a className="cp-actionbar__order" href={ORDER_URL}><SliceIcon />Order</a>}
        <Link href="/menu"><SliceIcon />Menu</Link>
        <a href={MAPS} target="_blank" rel="noopener noreferrer"><PinIcon />Find Us</a>
      </nav>
    </>
  );
}

function VisitSection({ status }: { status: ReturnType<typeof useOpenStatus> }) {
  return (
    <section className="cp-visit" id="contact" aria-labelledby="visit-title">
      <div className="cp-wrap cp-visit__grid">
        <div>
          <h2 className="cp-h2" id="visit-title">Find Us</h2>
          <div className="cp-visit__rows">
            <div className="cp-visit__row">
              <PinIcon />
              <a className="cp-visit__big" href={MAPS} target="_blank" rel="noopener noreferrer">1400 Freedom Blvd.<br />Watsonville, CA</a>
            </div>
            <div className="cp-visit__row"><PhoneIcon /><a className="cp-visit__big" href={PHONE}>(831) 724-2271</a></div>
            <div className="cp-visit__row">
              <ClockIcon />
              <div>
                <ul className="cp-hours">
                  {HOURS_ROWS.map((row) => (
                    <li
                      key={row.label}
                      data-days={row.days.join(",")}
                      className={status && row.days.includes(status.today) ? "is-today" : undefined}
                    >
                      <span>{row.label}</span> <span>{row.time}</span>
                    </li>
                  ))}
                </ul>
                <p className="cp-hours__status" data-cp-status="" data-state={status?.state} hidden={!status}>
                  <span className="cp-status__dot" aria-hidden="true" /><span data-cp-status-text="">{status?.text}</span>
                </p>
              </div>
            </div>
          </div>
          <div className="cp-social">
            <p>Get social! Follow us on here</p>
            <a href="https://www.facebook.com/cassidyspizzaofficial/" target="_blank" rel="noopener noreferrer" aria-label="Cassidy's Pizza on Facebook"><FacebookIcon /></a>
            <a href="https://www.instagram.com/cassidyspizza/?hl=en" target="_blank" rel="noopener noreferrer" aria-label="Cassidy's Pizza on Instagram"><InstagramIcon /></a>
          </div>
        </div>
        <div className="cp-map">
          <iframe src="https://maps.google.com/maps?q=Cassidy%27s%20Pizza%2C%201400%20Freedom%20Blvd%2C%20Watsonville%2C%20CA%2095076&z=15&output=embed" title="Cassidy's Pizza Location" loading="lazy" referrerPolicy="no-referrer-when-downgrade" allowFullScreen />
        </div>
      </div>
    </section>
  );
}