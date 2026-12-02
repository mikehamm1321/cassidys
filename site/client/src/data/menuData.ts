export interface MenuItem {
  id: number;
  name: string;
  description: string;
  image: string;
  category: string;
}

import pizzaImage1 from "@assets/IMG_8759.jpeg";
import pizzaImage2 from "@assets/IMG_8754.jpeg";
import pizzaImage3 from "@assets/IMG_8761.jpeg";
import wingsImage from "@assets/o-6.jpg";
import combinationImage from "@assets/o-3.jpg";
import appetizersImage from "@assets/o-10.jpg";
import saladsImage from "@assets/118309126_180076960192432_4116324367351435511_n.jpg";
import pepperoniImage from "@assets/120339673_187176666149128_8990371340475489572_n.jpg";

export const menuItems: MenuItem[] = [
  {
    id: 1,
    name: "Pepperoni",
    description: "Premium pepperoni, three cheese blend, traditional pizza sauce",
    image: pepperoniImage,
    category: "Pizza"
  },
  {
    id: 2,
    name: "Combination",
    description: "pepperoni, salami, mushroom, bellpepper, onion, black olive, linguica and sausage",
    image: combinationImage,
    category: "Pizza"
  },
  {
    id: 3,
    name: "Buffalo Wings",
    description: "",
    image: wingsImage,
    category: "Wings"
  },
  {
    id: 4,
    name: "Hot Sandwiches",
    description: "",
    image: pizzaImage1,
    category: "Sandwiches"
  },
  {
    id: 5,
    name: "Appetizers",
    description: "",
    image: appetizersImage,
    category: "Appetizers"
  },
  {
    id: 6,
    name: "Salads",
    description: "",
    image: saladsImage,
    category: "Salads"
  }
];
