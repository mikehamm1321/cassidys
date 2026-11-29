import { Link } from "wouter";
import { useEffect } from "react";
import { useScrollSpy } from "@/components/redesign/useScrollSpy";
import { ArrowRightIcon, PhoneIcon, SliceIcon } from "@/components/redesign/Icons";
import { ORDER_URL } from "@/lib/ordering";
import createPizza from "@assets/DMP_CassidysPizza-141_1765505305799.jpg";
import combination from "@assets/DMP_CassidysPizza-30_1765515566928.jpg";
import allMeat from "@assets/DMP_CassidysPizza-47_1764471724156.jpg";
import vegetarian from "@assets/DMP_CassidysPizza-42_1764472362090.jpg";
import italian from "@assets/DMP_CassidysPizza-56_1764473364671.jpg";
import chicken from "@assets/DMP_CassidysPizza-65_1764473169170.jpg";
import veggie from "@assets/DMP_CassidysPizza-78_1765510724214.jpg";
import pesto from "@assets/DMP_CassidysPizza-88_1765510845461.jpg";
import bacon from "@assets/DMP_CassidysPizza-98_1765511527660.jpg";
import mexican from "@assets/DMP_CassidysPizza-110_1765511597564.jpg";
import bbq from "@assets/DMP_CassidysPizza-118_1765511701564.jpg";
import wings from "@assets/DMP_CassidysPizza-153_1765511808903.jpg";
import twists from "@assets/DMP_CassidysPizza-156_1765511843296.jpg";
import bread from "@assets/IMG_2246_1765514210576.jpg";
import cheeseBread from "@assets/IMG_2248(1)_1765516470475.jpg";
import breadsticks from "@assets/DMP_CassidysPizza-160_1765511976244.jpg";
import sandwich from "@assets/IMG_1195_1786825094299.jpg";
import salad from "@assets/118309126_180076960192432_4116324367351435511_n_1751423225158.jpg";

const phone = "tel:+18317242271";
const toppings = ["Salami", "Pepperoni", "Sausage", "Linguica", "Ham", "Anchovies", "Bacon", "Garlic", "Chorizo", "Zucchini", "Artichokes", "Bell Pepper", "Jalapeno", "Mushroom", "Olives", "Pineapple", "Tomatoes", "White Onion", "Red Onion", "Pesto Sauce"];
const pies = [
  ["Combination", "Three cheeses, salami, pepperoni, mushrooms, bell peppers, diced onions, olives, linguica, and sausage.", combination],
  ["All Meat Combo", "Three cheeses, salami, pepperoni, linguica, and sausage.", allMeat],
  ["Vegetarian Combo", "Three cheeses, mushrooms, tomatoes, bell peppers, diced onions, olives, and artichokes.", vegetarian],
  ["Italian Delight", "Creamy sauce, three cheeses, pepperoni, mushrooms, sausage, fresh tomatoes, and fresh chopped garlic.", italian],
  ["Chicken Delight", "Creamy sauce, three cheeses, garlic, mushrooms, red onions, tomatoes, chicken, and seasoning.", chicken],
  ["Veggie Delight", "Creamy sauce, three cheeses, chopped garlic, artichoke hearts, tomatoes, onion, mushroom, zucchini, and seasoning.", veggie],
  ["Pesto Lovers Delight", "Pesto sauce, three cheeses, chopped garlic, mushrooms, olives, tomato, onions, and zucchini.", pesto],
  ["Bacon Supreme", "Creamy sauce, three cheeses, ham, tomatoes, sausage, and bacon.", bacon],
  ["Mexican Combo", "Three cheeses, chorizo, jalapeno, olive, onion, bell pepper.", mexican],
  ["BBQ Chicken", "BBQ sauce, three cheeses, chicken, black beans, tomatoes, and red onion.", bbq],
] as const;
const appetizersLeft = [
  ["Buffalo Wings - 5 Piece", "Crispy chicken wings tossed in our signature buffalo sauce.", wings],
  ["Buffalo Wings - 10 Piece", "Crispy chicken wings tossed in our signature buffalo sauce.", wings],
] as const;
const appetizersRight = [
  ["Garlic Twists - Small 3 Piece", "Freshly baked twisted bread brushed with garlic butter.", twists],
  ["Garlic Twists - Large 6 Piece", "Freshly baked twisted bread brushed with garlic butter.", twists],
  ["Garlic Bread", "Classic garlic bread baked to golden perfection.", bread],
  ["Garlic Bread with Cheese", "Garlic bread topped with melted mozzarella cheese.", cheeseBread],
  ["Bread Sticks", "Soft, warm bread sticks served with marinara sauce.", breadsticks],
] as const;

function SmallItem({ name, description, image, width, height }: { name: string; description: string; image: string; width: string; height: string }) {
  return <li className="cp-item"><img src={image} alt={name} width={width} height={height} loading="lazy" decoding="async" /><div><h4 className="cp-h4">{name}</h4><p>{description}</p></div></li>;
}

export default function Menu() {
  const active = useScrollSpy(["pizzas", "appetizers", "sandwiches", "salads"]);
  useEffect(() => {
    const link = document.querySelector<HTMLAnchorElement>(`.cp-catnav a[href="#${active}"]`);
    const bar = link?.closest("ul");
    if (link && bar && bar.scrollWidth > bar.clientWidth) {
      bar.scrollTo({
        left: link.offsetLeft - 16,
        behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth",
      });
    }
  }, [active]);
  return (
    <>
      <div className="cp-pagehead">
        <div className="cp-wrap cp-pagehead__inner">
          <h1 className="cp-h1">Our Menu</h1>
          <a className="cp-btn cp-btn--sauce" href={phone}><PhoneIcon />Call to Order: (831) 724-2271</a>
        </div>
      </div>
      <nav className="cp-catnav" aria-label="Menu categories">
        <div className="cp-wrap"><ul>
          {[["pizzas", "Pizzas"], ["appetizers", "Appetizers"], ["sandwiches", "Sandwiches"], ["salads", "Salads"]].map(([id, text]) => (
            <li key={id}><a href={`#${id}`} className={active === id ? "is-active" : undefined} aria-current={active === id ? "true" : undefined}>{text}</a></li>
          ))}
        </ul></div>
      </nav>
      <div className="cp-wrap">
        <section className="cp-menu-section" id="pizzas" aria-labelledby="pizzas-title">
          <div className="cp-menu-head"><h2 className="cp-h2" id="pizzas-title">Pizzas</h2><p>Handcrafted pizzas made with our signature three-cheese blend</p></div>
          <div className="cp-byo">
            <img className="cp-byo__img" src={createPizza} alt="Create Your Own" width="1200" height="800" loading="lazy" decoding="async" />
            <div>
              <h3 className="cp-h3">Create Your Own</h3>
              <p className="cp-byo__desc">Build your perfect pizza with your choice of toppings on our signature crust.</p>
              <div className="cp-byo__actions"><a className="cp-btn cp-btn--outline cp-btn--sm" href={phone}><PhoneIcon />Order Now</a>{ORDER_URL && <> <a className="cp-btn cp-btn--sauce cp-btn--sm" href={ORDER_URL}><SliceIcon />Order Online</a></>}</div>
              <h4 className="cp-group-title">Fresh Toppings</h4>
              <ul className="cp-toppings">{toppings.map((item) => <li key={item}>{item}</li>)}</ul>
            </div>
          </div>
          <h3 className="cp-group-title">Specialty Pizzas</h3>
          <ul className="cp-pies">{pies.map(([name, description, image], index) => (
            <li className={`cp-pie${index === 0 ? " cp-pie--feature" : ""}`} key={name}>
              <img className="cp-pie__img" src={image} alt={name} width="1200" height="800" loading="lazy" decoding="async" />
              <div><h4 className="cp-h4">{name}</h4><p>{description}</p></div>
            </li>
          ))}</ul>
        </section>
        <section className="cp-menu-section" id="appetizers" aria-labelledby="appetizers-title">
          <div className="cp-menu-head"><h2 className="cp-h2" id="appetizers-title">Appetizers</h2><p>Perfect starters to share</p></div>
          <div className="cp-cols">
            <div><h3 className="cp-group-title">Wings</h3><ul>{appetizersLeft.map(([name, description, image]) => <SmallItem key={name} name={name} description={description} image={image} width="1200" height="800" />)}</ul></div>
            <div><h3 className="cp-group-title">Bread</h3><ul>{appetizersRight.map(([name, description, image]) => {
              const dimensions = image === bread ? ["1170", "978"] : image === cheeseBread ? ["1170", "611"] : image === breadsticks ? ["960", "1200"] : ["1200", "800"];
              return <SmallItem key={name} name={name} description={description} image={image} width={dimensions[0]} height={dimensions[1]} />;
            })}</ul></div>
          </div>
        </section>
        <div className="cp-cols">
          <section className="cp-menu-section" id="sandwiches" aria-labelledby="sandwiches-title">
            <div className="cp-menu-head"><h2 className="cp-h2" id="sandwiches-title">Sandwiches</h2><p>Oven-baked sandwiches on fresh french rolls</p></div>
            <ul><li className="cp-item cp-item--lg"><img src={sandwich} alt="Oven-Baked Sandwich" width="1170" height="1158" loading="lazy" decoding="async" /><div><h4 className="cp-h4">Oven-Baked Sandwich</h4><p>Your choice of ham, turkey, salami, pastrami, or combo (ham, salami, turkey) served on a french roll with your choice of chips or a side green salad.</p></div></li></ul>
          </section>
          <section className="cp-menu-section" id="salads" aria-labelledby="salads-title">
            <div className="cp-menu-head"><h2 className="cp-h2" id="salads-title">Salads</h2><p>Fresh, crisp salads</p></div>
            <h3 className="cp-group-title">Salads</h3>
            <ul><li className="cp-item cp-item--lg"><img src={salad} alt="To Go Salad" width="981" height="1200" loading="lazy" decoding="async" /><div><h4 className="cp-h4">To Go Salad</h4><p>Your choice of ranch, italian, blue cheese or thousand island dressing.</p></div></li></ul>
          </section>
        </div>
        <div className="cp-callout"><p>Looking for pizza sizes, crust options and lunch specials?</p><Link className="cp-link" href="/full-menu">See the full menu <ArrowRightIcon /></Link></div>
      </div>
      <section className="cp-orderband" aria-labelledby="order-title">
        <div className="cp-wrap cp-orderband__inner">
          <div><h2 className="cp-h2" id="order-title">Ready to Order?</h2><p>Call us now for pickup or delivery</p></div>
          <div className="cp-orderband__side"><a className="cp-btn cp-btn--mustard" href={phone}><PhoneIcon />(831) 724-2271</a>{ORDER_URL && <a className="cp-btn cp-btn--onsauce" href={ORDER_URL}><SliceIcon />Order Online</a>}<p className="cp-orderband__addr">1400 Freedom Blvd, Watsonville, CA 95076</p></div>
        </div>
      </section>
    </>
  );
}