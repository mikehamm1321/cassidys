import { Stamp } from "@/components/redesign/Stamp";
import { ORDER_URL } from "@/lib/ordering";
import { PhoneIcon, SliceIcon } from "@/components/redesign/Icons";
import storefrontImage from "@assets/Cassidy's Pizza_0.jpg";
import awardImage from "@assets/e98bc7dd2632a9c5335b1703d996414d.jpeg";

export default function About() {
  return (
    <>
      <section className="cp-story">
        <div className="cp-wrap cp-story__grid">
          <div>
            <h1 className="cp-h1">Our Story</h1>
            <h2 className="cp-story__kicker">A Watsonville Tradition</h2>
            <div className="cp-prose">
              <p>Since 1975, Cassidy's Pizza has been a beloved part of the Watsonville community. Proudly family-owned and operated since 1996, our pizzeria has served generations with handcrafted, flavorful pizzas made from real, fresh ingredients.</p>
              <p>Located in the heart of town at 1400 Freedom Blvd, we're honored to support local schools, community organizations, and neighborhood events—strengthening the roots that tie us to Watsonville.</p>
            </div>
            <div className="cp-stats">
              <div className="cp-stat"><p className="cp-stat__num">50</p><p className="cp-stat__label cp-label">Years Strong</p></div>
              <div className="cp-stat"><p className="cp-stat__num">3</p><p className="cp-stat__label cp-label">Generations</p></div>
            </div>
          </div>
          <figure className="cp-print">
            <img src={storefrontImage} alt="Cassidy's Pizza restaurant exterior" width="480" height="374" />
          </figure>
        </div>
      </section>
      <section className="cp-press cp-section--tint" aria-label="Community">
        <div className="cp-wrap">
          <figure className="cp-family">
            <img className="cp-family__img" src="/images/family-owners.jpg" alt="Cassidy's Pizza family owners" width="1400" height="982" loading="lazy" decoding="async" />
            <div className="cp-award"><img src={awardImage} alt="Cassidy's Pizza Logo" width="472" height="517" loading="lazy" decoding="async" /></div>
          </figure>
        </div>
      </section>
      <section className="cp-quality" aria-labelledby="quality-title">
        <div className="cp-wrap cp-quality__grid">
          <div className="cp-quality__media">
            <img src="/images/pizza-serving.jpg" alt="Cassidy's Pizza employee serving fresh pizza" width="1120" height="1400" loading="lazy" decoding="async" />
            <Stamp className="cp-quality__stamp" />
          </div>
          <div className="cp-prose">
            <h2 className="cp-h2" id="quality-title">Quality You Can Taste</h2>
            <p>Recognized by city leaders and featured in Good Times Magazine for outstanding service, Cassidy's remains a place where families and friends gather to share stories, celebrations, and slices.</p>
            <p>We proudly use locally sourced produce and real California cheese—never compromising on taste or quality. Whether you're dining in, grabbing takeout, or enjoying pizza delivery, we're here to offer you the best family-friendly pizza in Watsonville.</p>
            <p className="cp-pull">Experience the warmth, tradition, and flavor that make Cassidy's Pizza a true local favorite.</p>
          </div>
        </div>
      </section>
      <section className="cp-orderband" aria-labelledby="visit-us-title">
        <div className="cp-wrap cp-orderband__inner">
          <div><h3 className="cp-h2" id="visit-us-title">Come Visit Us</h3><p>1400 Freedom Blvd, Watsonville, CA</p></div>
          <div className="cp-orderband__side"><a className="cp-btn cp-btn--mustard" href="tel:+18317242271"><PhoneIcon />Call (831) 724-2271</a>{ORDER_URL && <a className="cp-btn cp-btn--onsauce" href={ORDER_URL}><SliceIcon />Order Online</a>}</div>
        </div>
      </section>
    </>
  );
}