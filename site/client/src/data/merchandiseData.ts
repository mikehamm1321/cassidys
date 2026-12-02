export interface MerchandiseItem {
  id: number;
  name: string;
  description: string;
  price: number;
  icon: string;
  color: string;
  shopifyUrl?: string;
}

export const merchandiseItems: MerchandiseItem[] = [
  {
    id: 1,
    name: "Vintage Logo Tee",
    description: "Classic burgundy with gold logo",
    price: 24.99,
    icon: "👕",
    color: "bg-burgundy",
    shopifyUrl: "https://cassidys-pizzeria.myshopify.com/products/vintage-logo-tee"
  },
  {
    id: 2,
    name: "Logo Baseball Cap",
    description: "Embroidered logo, adjustable",
    price: 19.99,
    icon: "🧢",
    color: "bg-dark-brown",
    shopifyUrl: "https://cassidys-pizzeria.myshopify.com/products/logo-baseball-cap"
  },
  {
    id: 3,
    name: "Ceramic Mug",
    description: "15oz, dishwasher safe",
    price: 14.99,
    icon: "☕",
    color: "bg-warm-gold",
    shopifyUrl: "https://cassidys-pizzeria.myshopify.com/products/ceramic-mug"
  },
  {
    id: 4,
    name: "Kitchen Apron",
    description: "Professional grade canvas",
    price: 29.99,
    icon: "👨‍🍳",
    color: "bg-sage-green",
    shopifyUrl: "https://cassidys-pizzeria.myshopify.com/products/kitchen-apron"
  }
];
