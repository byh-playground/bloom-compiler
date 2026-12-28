// Orbit Run. Steer the ship, collect fuel and dodge incoming rocks.
// Ordinary game logic. Each wave replenishes the belt from the edges.
/** @bloom entity */
class Rock {
    px = 0;
    py = 0;
    dx = 0;
    dy = 0;
    fuel = 0;
    advance() {
        this.px = Math.fround(this.px + this.dx);
        this.py = Math.fround(this.py + this.dy);
    }
}
class Orbit {
    #belt;
    #at(i) {
        return this.#belt[i];
    }
    constructor(size) {
        this.size = size;
        this.#belt = new Array(size).fill(null);
        this.x = 400;
        this.y = 300;
        this.score = 0;
        this.shield = 50000;
        this.frame = 0;
        for (let i = 0; i < size; i++) this.launch(i);
    }
    /** @bloom optimize */
    launch(i) {
        this.#belt[i] = new Rock();
        const rock = this.#at(i);
        const seed = i * 37 + this.frame * 11;
        rock.px = Math.fround(this.frame ? 800 : seed % 800);
        rock.py = Math.fround((seed * 7 + (i % 29)) % 600);
        rock.dx = Math.fround(-1.25 - (i % 17) * 0.125);
        rock.dy = Math.fround(((seed % 13) - 6) * 0.1);
        rock.fuel = i % 7 === 0 ? 1 : 0;
    }
    /** @bloom optimize */
    steer(x, y) {
        this.x = Math.min(800, Math.max(0, x));
        this.y = Math.min(600, Math.max(0, y));
    }
    /** @bloom optimize */
    advanceFrame() {
        if (this.shield <= 0) return;
        this.frame++;
        for (let i = 0; i < this.size; i++) {
            const rock = this.#at(i);
            if (!rock) {
                if (this.frame % 15 === 0) this.launch(i);
                continue;
            }
            rock.advance();
            const u = rock.px - this.x,
                v = rock.py - this.y;
            if (u * u + v * v < 64) {
                if (rock.fuel) this.score += 5;
                else this.shield--;
                this.#belt[i] = null;
            } else if (rock.px < 0 || rock.py < 0 || rock.py > 600) {
                this.#belt[i] = null;
            }
        }
    }
    /** @bloom output f32 */
    /** @bloom optimize */
    draw(buffer) {
        let p = 0;
        for (let i = 0; i < this.size; i++) {
            const rock = this.#at(i);
            if (!rock) continue;
            buffer[p++] = rock.px;
            buffer[p++] = rock.py;
            buffer[p++] = rock.fuel;
        }
        return p / 3;
    }
}
