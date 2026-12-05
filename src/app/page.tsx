import HomeView from "@/components/HomeView";
import hardEval from "@/data/eval-dificil.json";
import evalResults from "@/data/eval-results.json";

export default function Home() {
  return <HomeView savedEval={evalResults} hardEval={hardEval} />;
}
