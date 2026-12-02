import { Switch, Route, Router, useLocation } from "wouter";
import { useEffect } from "react";
import { queryClient } from "./lib/queryClient";
import { QueryClientProvider } from "@tanstack/react-query";
import { Toaster } from "@/components/ui/toaster";
import { TooltipProvider } from "@/components/ui/tooltip";
import SiteLayout from "@/components/redesign/SiteLayout";
import Home from "@/pages/Home";
import Menu from "@/pages/Menu";
import FullMenu from "@/pages/FullMenu";
import About from "@/pages/About";
import NotFound from "@/pages/not-found";
import { pageSeo } from "./seo";

function Seo() {
  const [path] = useLocation();
  useEffect(() => {
    const seo = pageSeo[path as keyof typeof pageSeo];
    if (!seo) return;
    document.title = seo.title;
    const update = (selector: string, attribute: string, value: string) => {
      document.querySelector(selector)?.setAttribute(attribute, value);
    };
    update('meta[name="description"]', "content", seo.description);
    update('meta[property="og:title"]', "content", seo.title);
    update('meta[property="og:description"]', "content", seo.description);
    update('meta[property="og:url"]', "content", `https://cassidyspizza.com${path === "/" ? "/" : path}`);
    update('link[rel="canonical"]', "href", `https://cassidyspizza.com${path === "/" ? "/" : path}`);
  }, [path]);
  return null;
}

function SiteRoutes() {
  return (
    <SiteLayout>
      <Seo />
      <Switch>
        <Route path="/" component={Home} />
        <Route path="/menu" component={Menu} />
        <Route path="/full-menu" component={FullMenu} />
        <Route path="/about" component={About} />

        <Route component={NotFound} />
      </Switch>
    </SiteLayout>
  );
}

function App({ ssrPath }: { ssrPath?: string }) {
  return (
    <QueryClientProvider client={queryClient}>
      <TooltipProvider>
        <Toaster />
        {ssrPath ? <Router ssrPath={ssrPath}><SiteRoutes /></Router> : <SiteRoutes />}
      </TooltipProvider>
    </QueryClientProvider>
  );
}

export default App;
