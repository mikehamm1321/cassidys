import { Link } from "wouter";
import { ArrowLeftIcon } from "@/components/redesign/Icons";
import pizzaImage from "@assets/474533146_1046839117460558_768154236630941124_n.jpg";
import garlicBreadImage from "@assets/o-9.jpg";
import sandwichImage from "@assets/89824890_134093721457423_1822418837748842496_n.jpg";

const toppings = ["Salami", "Pepperoni", "Sausage", "Linguica", "Ham", "Anchovies", "Bacon", "Garlic", "Chorizo", "Zucchini", "Artichokes", "Bell Pepper", "Jalapeno", "Mushroom", "Olives", "Pineapple", "Tomatoes", "White Onion", "Red Onion", "Pesto Sauce"];
const combos = [
  ["COMBINATION", "Three cheeses, salami, pepperoni, mushrooms, bell peppers, diced onions, olives, linguica, and sausage."],
  ["ALL MEAT COMBO", "Three cheeses, salami, pepperoni, linguica, and sausage."],
  ["VEGETARIAN COMBO", "Three cheeses, mushrooms, tomatoes, bell peppers, diced onions, olives, and artichokes."],
  ["ITALIAN DELIGHT", "Creamy sauce, three cheeses, pepperoni, mushrooms, sausage, fresh tomatoes, and fresh chopped garlic."],
  ["CHICKEN DELIGHT", "Creamy sauce, three cheeses, garlic, mushrooms, red onions, tomatoes, chicken, and seasoning."],
  ["VEGGIE DELIGHT", "Creamy sauce, three cheeses, chopped garlic, artichoke hearts, tomatoes, onion, mushroom, zuccini, and seasoning."],
  ["PESTO LOVERS DELIGHT", "Pesto sauce, three cheeses, chopped garlic, mushrooms, olives, tomato, onions, and zuccini."],
  ["BACON SUPREME", "Creamy sauce, three cheeses, ham, tomatoes, sausage, and bacon."],
  ["MEXICAN COMBO", "Three Cheeses, Chorizo, Jalepeno, Olive, Onion, Bell Pepper."],
  ["BBQ CHICKEN", "BBQ Sauce, three cheeses, chicken, black beans, tomatoes, and red onion."],
];

function Dots({ values, two = false }: { values: string[]; two?: boolean }) {
  return <ul className={`cp-dots${two ? " cp-dots--2" : ""}`}>{values.map((item) => <li key={item}>{item}</li>)}</ul>;
}

export default function FullMenu() {
  return (
    <div className="cp-sheet-page">
      <div className="cp-wrap">
        <Link className="cp-backlink" href="/menu"><ArrowLeftIcon />Back to Menu</Link>
        <article className="cp-sheet">
          <h1 className="cp-h1 cp-sheet__title">Full <span className="cp-accent">Menu</span></h1>
          <h2 className="cp-sheet-h2"><span className="cp-sheet-h2__text">CREATE YOUR OWN <span className="cp-accent">PIZZA</span></span></h2>
          <div className="cp-sheet-cyo">
            <div className="cp-sheet-cyo__stack">
              <div><h3 className="cp-sheet-h3">SIZES AVAILABLE</h3><Dots values={["Personal", "Small", "Medium", "Large", "Extra Large"]} /></div>
              <div><h3 className="cp-sheet-h3">CRUST OPTIONS</h3><Dots values={["Regular Crust", "Pan Crust"]} /></div>
            </div>
            <div><h3 className="cp-sheet-h3">FRESH TOPPINGS</h3><Dots values={toppings} two /></div>
          </div>
          <img className="cp-sheet-photo" src={pizzaImage} alt="Delicious specialty combination pizza" width="2048" height="1365" loading="lazy" decoding="async" />
          <h2 className="cp-sheet-h2"><span className="cp-sheet-h2__text">SPECIALTY <span className="cp-accent">COMBINATIONS</span></span></h2>
          <div className="cp-combos">{combos.map(([name, description]) => <div key={name}><h3>{name}</h3><p>{description}</p></div>)}</div>
          <div className="cp-sheet-trio">
            <div>
              <img className="cp-sheet-thumb" src={garlicBreadImage} alt="Delicious garlic bread appetizer" width="1000" height="666" loading="lazy" decoding="async" />
              <h2 className="cp-sheet-h2 cp-sheet-h2--left"><span className="cp-sheet-h2__text">APPETIZERS</span></h2>
              <Dots values={["Buffalo Wings (5pc or 10pc)", "Garlic Bread (with or without cheese)", "Garlic Twists (Small or Large)", "Bread Sticks"]} />
            </div>
            <div>
              <img className="cp-sheet-thumb" src={sandwichImage} alt="Fresh sandwich with salad" width="1440" height="1440" loading="lazy" decoding="async" />
              <h2 className="cp-sheet-h2 cp-sheet-h2--left"><span className="cp-sheet-h2__text">SANDWICHES</span></h2>
              <Dots values={["Pastrami", "Salami", "Pizza Sandwich", "Combo Sandwich", "Ham", "Turkey"]} />
              <p className="cp-sheet-note">Served on french roll with choice of chips or side green salad</p>
            </div>
            <div className="cp-lunch">
              <h2 className="cp-sheet-h2 cp-sheet-h2--left"><span className="cp-sheet-h2__text">LUNCH SPECIALS</span></h2>
              <p className="cp-lunch__days">MON-FRI 11-4</p>
              <h3>Personal One Topping Pizza &amp; Soda</h3>
              <h3>Sandwich &amp; Soda</h3>
              <h3>Personal Pizza, Salad &amp; Soda</h3>
              <h3>Sandwich, Salad &amp; Soda</h3>
            </div>
          </div>
          <div className="cp-sheet__foot">
            <h2>CASSIDY'S PIZZA</h2>
            <p>1400 Freedom Blvd, Watsonville, CA 95076</p>
            <p><a href="tel:+18317242271">(831) 724-2271</a></p>
            <p className="cp-label">WE DELIVER • NOW OPEN AT 11:00AM EVERY DAY</p>
          </div>
        </article>
      </div>
    </div>
  );
}