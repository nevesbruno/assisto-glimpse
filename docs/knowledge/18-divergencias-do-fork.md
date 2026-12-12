# Divergências do fork

## Fundo do canvas desligado

O fundo animado do canvas nasce desligado (`off`, sem twinkle) para poupar CPU em testes e no uso; o efeito continua disponível em Configurações > Aparência.

## Apenas Linux

O Glimpse é Linux-only. Não há suporte, build nem debug de macOS e Windows no fork: o uso diário é em Linux e tempo de CI e de debug em plataforma sem usuário não se paga.

No CI, os jobs `macos-platform`, `ci-macos` e `platform-e2e-windows` continuam no workflow, mas só rodam no repositório upstream, via `if: github.repository == 'DeadWaveWave/opencove'`. A guarda evita apagar jobs e reduz o conflito do merge semanal do upstream.

O job agregado `main-status` acompanha apenas `ci-ubuntu`, `e2e-ubuntu`, `web-canvas-continuity-ubuntu` e `e2e-duration-summary`. No `release.yml`, as matrizes de build e de verificação criam apenas o job Linux no fork; as entradas de macOS e Windows ficam no upstream.
