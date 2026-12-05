import HomeView from "@/components/HomeView";
import evalResults from "@/data/eval-results.json";

export default function Home() {
  return <HomeView savedEval={evalResults} />;
}
