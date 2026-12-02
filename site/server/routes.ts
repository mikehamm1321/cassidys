import type { Express } from "express";
import { createServer, type Server } from "http";
import { storage } from "./storage";

export async function registerRoutes(app: Express): Promise<Server> {
  // Contact form submission API
  app.post("/api/contact", async (req, res) => {
    try {
      const { name, email, phone, message } = req.body;
      
      if (!name || !email || !message) {
        return res.status(400).json({ message: "Missing required contact information" });
      }

      // In a real implementation, this would send an email or save to database
      console.log("Contact form submission:", { name, email, phone, message });

      res.json({ message: "Contact form submitted successfully" });
    } catch (error) {
      res.status(500).json({ message: "Failed to submit contact form" });
    }
  });

  // Business information API
  app.get("/api/business-info", async (req, res) => {
    try {
      const businessInfo = {
        name: "Cassidy's Pizzeria",
        address: {
          street: "123 Little Italy Street",
          city: "New York",
          state: "NY",
          zip: "10013"
        },
        phone: "(555) 123-PIZZA",
        email: "hello@cassidyspizzeria.com",
        hours: {
          "Monday": "11:00 AM - 10:00 PM",
          "Tuesday": "11:00 AM - 10:00 PM",
          "Wednesday": "11:00 AM - 10:00 PM",
          "Thursday": "11:00 AM - 10:00 PM",
          "Friday": "11:00 AM - 11:00 PM",
          "Saturday": "11:00 AM - 11:00 PM",
          "Sunday": "12:00 PM - 9:00 PM"
        },
        socialMedia: {
          facebook: "https://facebook.com/cassidyspizzeria",
          instagram: "https://instagram.com/cassidyspizzeria",
          googleBusiness: "https://www.google.com/maps/place/123+Little+Italy+Street,+New+York,+NY+10013"
        }
      };

      res.json(businessInfo);
    } catch (error) {
      res.status(500).json({ message: "Failed to fetch business information" });
    }
  });

  const httpServer = createServer(app);
  return httpServer;
}
