import { useEffect, useRef, useState } from 'react';
import { Game } from './game/game';
import { useUI } from './game/store';
import { Menu, SettingsPanel, Pause, ReportScreen } from './ui/Screens';
import { Hud } from './ui/Hud';

export default function App() {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [game, setGame] = useState<Game | null>(null);
  const s = useUI();

  useEffect(() => {
    const g = new Game(canvasRef.current!);
    setGame(g);
    (window as unknown as { __game?: Game }).__game = g;
    return () => {
      g.dispose();
      setGame(null);
    };
  }, []);

  const inGame = s.screen === 'game' || s.screen === 'pause';
  return (
    <div className="fixed inset-0 bg-black overflow-hidden" style={{ cursor: inGame ? 'none' : 'default' }}>
      <canvas ref={canvasRef} className="absolute inset-0 w-full h-full block" />
      {s.screen === 'menu' && <Menu game={game} />}
      {s.screen === 'settings' && <SettingsPanel s={s.settings} game={game} />}
      {inGame && <Hud s={s} />}
      {s.screen === 'pause' && <Pause game={game} />}
      {s.screen === 'report' && <ReportScreen s={s} game={game} />}
      <div className="absolute inset-0 bg-black pointer-events-none" style={{ opacity: s.black, transition: s.black >= 1 ? 'opacity 0.35s' : 'opacity 0.9s' }} />
    </div>
  );
}
