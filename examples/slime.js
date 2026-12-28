/** @bloom entity */
class Unit {
    x = 0;
    y = 0;
    mass = 0;
    offsetX = 0;
    offsetY = 0;
    velocityX = 0;
    velocityY = 0;
    kind = 0;
    cooldown = 0;
    flash = 0;
    marked = 0;
    /** @bloom i32 */
    targetId = -1;
    /** @bloom i32 */
    partnerId = -1;
    /** @bloom i32 */
    cellId = 0;
    get canDivide() {
        return (this.kind === 1 || this.kind === 2) && this.mass >= 20;
    }
    releaseMass() {
        const part = this.kind === 1 ? 10 : this.mass * 0.5;
        this.mass = Math.fround(this.mass - part);
        return part;
    }
    feedOn(corpse, rate) {
        const amount = Math.min(corpse.mass, rate);
        this.mass = Math.fround(this.mass + amount);
        corpse.mass = Math.fround(corpse.mass - amount);
    }
    absorb(other) {
        this.mass = Math.fround(this.mass + other.mass);
        this.flash = 5;
        this.partnerId = -1;
    }
}
class Battle {
    #units;
    #unit(id) {
        return this.#units[id];
    }
    /** @bloom defaults [null, 0, [0, 0, 0], 0] */
    constructor(n, stage, tech, kind) {
        this.n = n;
        /** @bloom array i32 */
        this.tech = tech;
        this.kind = kind;
        this.stage = stage;
        /** @bloom i32 */
        this.tick = 0;
        this.kills = 0;
        this.mx = this.my = 0;
        this.split = this.merge = false;
        this.absorb = false;
        /** @bloom stack i32 */
        this.free = [];
        /** @bloom i32 */
        this.count = 0;
        this.ally = this.enemy = 0;
        this.limit = 0;
        const m = n || [42, 112, 260, 600, 1400, 3500, 9000, 23000, 50000][stage],
            cols = Math.ceil(Math.sqrt(m * 0.68)),
            rows = Math.ceil(m / cols);
        this.w = Math.max(580, cols * 24 + 300);
        this.h = Math.max(344, rows * 11 + 120);
        /** @bloom i32 */
        this.gw = Math.ceil(this.w / 16) + 4;
        this.gh = Math.ceil(this.h / 16) + 4;
        /** @bloom array i32 */
        for (let k of ['a', 'e', 'food']) this[k] = new Array(this.gw * this.gh).fill(0);
        /** @bloom i32 */
        this.cap = 2 * m + Math.ceil((n ? n * 10 : 0) / 10) + m * 2 + 2000;
        this.#units = new Array(this.cap).fill(null);
        /** @bloom array i32 */
        this.next = new Array(this.cap).fill(0);
        this.spawn(1, this.w / 2 - (n ? 112 : 76), this.h / 2, 320 + tech[0] * 90);
        let seed = 1234;
        const rand = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 4294967296;
        for (let side = 0; side < 2; side++) {
            const total = side ? m : n - 1;
            for (let j = 0; j < total; j++) {
                let row = Math.floor(j / cols),
                    col = j % cols,
                    oy = (row - (rows - 1) / 2) * 10 + (rand() - 0.5) * 4,
                    off = col * 11 + Math.sin(row * 0.22) * 7 + rand() * 4;
                let x = this.w / 2 + (side ? 1 : -1) * (side ? 64 + off : 64 + off),
                    y = this.h / 2 + oy;
                let id = this.spawn(side ? 3 : 2, x, y, side ? (n ? 9 : 4 + stage * 0.48) : 10);
                const member = this.#unit(id);
                member.offsetX = Math.fround(x - this.#unit(0).x);
                member.offsetY = Math.fround(y - this.#unit(0).y);
                member.cooldown = j % 9;
            }
        }
        this.build();
        /** @bloom array i32 */
        this.guard = new Array(this.a.length).fill(0);
        /** @bloom array i32 */
        this.front = new Array(this.a.length).fill(0);
        /** @bloom array i32 */
        this.queue = new Array(this.a.length).fill(0);
        this.field();
    }
    field() {
        this.mapTargets(this.e, this.front);
        if (this.n) this.mapTargets(this.a, this.guard);
    }
    mapTargets(grid, f) {
        let q = this.queue,
            w = this.gw,
            k = 0;
        f.fill(-1);
        for (let c = 0; c < f.length; c++)
            if (grid[c] >= 0) {
                q[k++] = c;
                f[c] = grid[c];
            }
        for (let h = 0; h < k; h++) {
            let c = q[h];
            for (let j = 0; j < 4; j++) {
                let a = c + (j === 0 ? w : j === 1 ? -w : j === 2 ? 1 : -1);
                if (f[a] === -1 && (j < 2 || Math.floor(a / w) === Math.floor(c / w))) {
                    q[k++] = a;
                    f[a] = f[c];
                }
            }
        }
    }
    spawn(t, x, y, m) {
        let i = this.free.length ? this.free.pop() : this.count++;
        this.#units[i] = new Unit();
        this.#unit(i).x = Math.fround(x);
        this.#unit(i).y = Math.fround(y);
        this.#unit(i).mass = Math.fround(m);
        this.#unit(i).kind = t;
        if (t === 3) this.enemy++;
        else if (t <= 2) this.ally++;
        return i;
    }
    erase(i) {
        if (this.#unit(i)?.kind === 2) this.ally--;
        this.#units[i] = null;
        this.free.push(i);
    }
    build() {
        this.a.fill(-1);
        this.e.fill(-1);
        this.food.fill(-1);
        for (let i = 0; i < this.count; i++) {
            let t = this.#unit(i)?.kind;
            if (!t) continue;
            let c = (((this.#unit(i).y / 16) | 0) + 2) * this.gw + ((this.#unit(i).x / 16) | 0) + 2,
                g = t === 4 ? this.food : t === 3 ? this.e : this.a;
            this.#unit(i).cellId = c;
            this.next[i] = g[c];
            g[c] = i;
        }
    }
    near(i, g, d, match = false) {
        let b = -1,
            x = this.#unit(i).x,
            y = this.#unit(i).y,
            c = this.#unit(i).cellId,
            w = this.gw;
        for (let r = c - w; r <= c + w; r += w)
            for (let k = r - 1; k <= r + 1; k++) {
                let tries = 0;
                for (let j = g[k]; j >= 0 && tries++ < 14; j = this.next[j]) {
                    if (
                        i === j ||
                        !this.#unit(j)?.kind ||
                        (g === this.e && this.#unit(j)?.kind !== 3) ||
                        (match && (j === 0 || this.#unit(j).partnerId >= 0 || this.#unit(j).marked))
                    )
                        continue;
                    let u = this.#unit(j).x - x,
                        v = this.#unit(j).y - y,
                        z = u * u + v * v;
                    if (z < d) {
                        d = z;
                        b = j;
                        if (z < 4) return j;
                    }
                }
            }
        return b;
    }
    /** @bloom optimize */
    divide() {
        this.cancelPairs();
        let end = this.count;
        for (let slot = 0; slot < end; slot++) if (this.#unit(slot)?.kind) this.#unit(slot).marked = 0;
        for (let i = 0; i < end; i++) {
            const actor = this.#unit(i);
            if (!actor || !actor.canDivide || actor.marked) continue;
            if (!this.free.length && this.count >= this.cap) break;
            let m = actor.releaseMass();
            let angle = i * 2.4 + this.tick * 0.71,
                r = i ? 6 : Math.sqrt(this.#unit(0).mass) * 0.78 + 6,
                u = Math.cos(angle) * r,
                v = Math.sin(angle) * r;
            let j = this.spawn(
                2,
                Math.max(4, Math.min(this.w - 4, actor.x + u)),
                Math.max(4, Math.min(this.h - 4, actor.y + v)),
                m,
            );
            this.#unit(j).marked = 1;
            this.#unit(j).offsetX = Math.fround(actor.offsetX + u);
            this.#unit(j).offsetY = Math.fround(actor.offsetY + v);
            actor.flash = this.#unit(j).flash = 4;
        }
    }
    cancelPairs() {
        for (let slot = 0; slot < this.count; slot++) if (this.#unit(slot)?.kind) this.#unit(slot).partnerId = -1;
    }
    /** @bloom optimize */
    join() {
        this.cancelPairs();
        this.build();
        for (let slot = 0; slot < this.count; slot++) if (this.#unit(slot)?.kind) this.#unit(slot).marked = 0;
        for (let i = 1; i < this.count; i++) {
            const actor = this.#unit(i);
            if (actor?.kind === 2 && actor.partnerId < 0) {
                let j = this.near(i, this.a, 16 * 16, true);
                if (j > 0) {
                    actor.partnerId = j;
                    this.#unit(j).partnerId = i;
                    actor.marked = this.#unit(j).marked = 1;
                }
            }
        }
    }
    /** @bloom host */
    input(k, v) {
        if (k === 'move') {
            [this.mx, this.my] = v;
            return;
        }
        if (k === 'split') {
            this.split = v;
            if (v) {
                this.merge = this.absorb = false;
                this.divide();
                /** @bloom i32 */
                this.st = this.tick;
            }
        }
        if (k === 'merge') {
            this.merge = v;
            this.absorb = false;
            if (v) {
                this.split = false;
                this.join();
                /** @bloom i32 */
                this.mt = this.tick;
            }
        }
    }
    /** @bloom optimize */
    step() {
        if (this.#unit(0).mass <= 0 || !this.enemy) return;
        this.tick++;
        if (this.split && (this.tick - this.st) % 5 === 0) this.divide();
        if (this.merge && this.tick - this.mt === 10) {
            this.absorb = true;
            this.cancelPairs();
        }
        this.build();
        if (this.tick % 8 === 0) this.field();
        const leader = this.#unit(0);
        let speed = 2.35,
            hr = Math.sqrt(leader.mass) * 0.78 + 3;
        for (let i = 0; i < this.count; i++) {
            const actor = this.#unit(i);
            if (!actor || actor.kind === 4) continue;
            let t = actor.kind;
            if (actor.flash) actor.flash--;
            if (actor.cooldown) actor.cooldown--;
            let enemy = t === 3,
                ux = 0,
                uy = 0,
                j = actor.targetId,
                pull = t === 2 && this.absorb,
                link = actor.partnerId,
                dist;
            if (link >= 0 && (this.#unit(link)?.kind !== 2 || this.#unit(link).partnerId !== i))
                link = actor.partnerId = -1;
            if (pull || link >= 0) {
                j = pull ? 0 : link;
                ux = this.#unit(j).x - actor.x;
                uy = this.#unit(j).y - actor.y;
                let reach = 2 + 0.75 * (Math.sqrt(this.#unit(j).mass) + Math.sqrt(actor.mass));
                if (ux * ux + uy * uy < reach * reach) {
                    this.#unit(j).absorb(actor);
                    this.erase(i);
                    continue;
                }
            } else {
                if (
                    j < 0 ||
                    !this.#unit(j)?.kind ||
                    (enemy ? this.#unit(j)?.kind > 2 : this.#unit(j)?.kind !== 3) ||
                    ((i + this.tick) & 3) === 0
                ) {
                    if (((i + this.tick) & 3) === 0 || !i || j >= 0) {
                        j = this.near(i, enemy ? this.a : this.e, 480);
                        actor.targetId = j;
                    } else j = -1;
                }
                if (
                    enemy &&
                    (j < 0 || hr > 24) &&
                    (actor.x - leader.x) ** 2 + (actor.y - leader.y) ** 2 < (hr + 7) ** 2
                )
                    j = 0;
                if (!i && hr > 16) {
                    let m = Math.ceil(hr / 16),
                        cc = leader.cellId,
                        best = (hr + 3) ** 2;
                    for (let row = -m; row <= m; row++)
                        for (let col = -m; col <= m; col++) {
                            let u = this.e[cc + row * this.gw + col];
                            if (!(u >= 0) || this.#unit(u)?.kind !== 3) continue;
                            let ds = (this.#unit(u).x - leader.x) ** 2 + (this.#unit(u).y - leader.y) ** 2;
                            if (ds < best) {
                                best = ds;
                                j = u;
                            }
                        }
                }
                if (!enemy && (!i || ((i + this.tick) & 1) === 0)) {
                    let f = this.near(i, this.food, 400);
                    if (f >= 0) {
                        let a = this.#unit(f).x - actor.x,
                            b = this.#unit(f).y - actor.y,
                            q = a * a + b * b;
                        if (q < (5 + Math.sqrt(actor.mass) * 0.8) ** 2) {
                            actor.feedOn(this.#unit(f), 0.42 + 0.15 * this.tech[1]);
                            if (this.#unit(f).mass <= 0.00001) this.erase(f);
                            if (i && j < 0) {
                                actor.velocityX = actor.velocityY = 0;
                                continue;
                            }
                        } else if (i && j < 0) {
                            ux = a;
                            uy = b;
                        }
                    }
                }
                if (j >= 0) {
                    const victim = this.#unit(j);
                    let a = victim.x - actor.x,
                        b = victim.y - actor.y;
                    dist = a * a + b * b;
                    let reach = 5.6 + 0.78 * Math.sqrt(enemy ? victim.mass : actor.mass);
                    if (dist <= reach * reach) {
                        if (!actor.cooldown && (!enemy || victim.mass > 0)) {
                            let relX = actor.velocityX - victim.velocityX,
                                relY = actor.velocityY - victim.velocityY;
                            let impact = Math.sqrt(4 + relX * relX + relY * relY);
                            let damage = enemy
                                ? (this.n ? 3.8 : 1.3 + 0.1 * this.stage) * (this.kind === 2 ? 0.72 : 1)
                                : actor.mass * impact * (0.215 + this.tech[2] * 0.035) * (this.kind === 1 ? 1.32 : 1);
                            victim.mass = Math.fround(Math.max(0, victim.mass - damage));
                            victim.flash = 3;
                            actor.cooldown = enemy ? 16 : 10;
                            if (!victim.mass) {
                                if (enemy) {
                                    if (j === 0) {
                                        this.ally--;
                                        return;
                                    }
                                    this.erase(j);
                                } else {
                                    victim.kind = 4;
                                    victim.mass = Math.fround(8);
                                    this.enemy--;
                                    this.kills++;
                                    actor.targetId = -1;
                                }
                            }
                        }
                        if (i) {
                            actor.velocityX = actor.velocityY = 0;
                            continue;
                        }
                    } else if (i) {
                        ux = a;
                        uy = b;
                    }
                }
                if (!i) {
                    ux = this.mx;
                    uy = this.my;
                } else if (!ux && !uy) {
                    if (enemy) {
                        ux = leader.x - actor.x;
                        uy = leader.y - actor.y;
                        if (this.n) {
                            let closest = this.guard[actor.cellId];
                            if (closest >= 0 && this.#unit(closest)?.kind && this.#unit(closest)?.kind <= 2) {
                                ux = this.#unit(closest).x - actor.x;
                                uy = this.#unit(closest).y - actor.y;
                            }
                        }
                        if (Math.abs(ux) > 70) uy *= 0.16;
                    } else {
                        let march = this.n ? Math.min(this.tick * 1.24, Math.max(0, -actor.offsetX + 65)) : 0;
                        ux = leader.x + actor.offsetX + march - actor.x;
                        uy = leader.y + actor.offsetY - actor.y;
                        let aim = this.front[actor.cellId];
                        if (aim >= 0 && this.#unit(aim)?.kind === 3 && ux * ux + uy * uy < 210 * 210) {
                            let ax = this.#unit(aim).x - actor.x,
                                ay = this.#unit(aim).y - actor.y;
                            if (ax * ax + ay * ay < 200 * 200) {
                                ux = ax;
                                uy = ay;
                            }
                        }
                        if (ux * ux + uy * uy < 12) {
                            ux = uy = 0;
                        }
                    }
                }
                if (i) {
                    let q = (enemy ? this.e : this.a)[actor.cellId];
                    if (q === i) q = this.next[i];
                    if (q > 0 && this.#unit(q)?.kind === t) {
                        let u = actor.x - this.#unit(q).x,
                            v = actor.y - this.#unit(q).y;
                        if (u * u + v * v < 38) {
                            ux += u * 10;
                            uy += v * 10;
                        }
                    }
                }
            }
            let l = Math.sqrt(ux * ux + uy * uy),
                s = enemy ? 1.48 : speed;
            if (!l) {
                actor.velocityX = actor.velocityY = 0;
                continue;
            }
            let v = s / (i ? Math.max(l, s) : Math.max(l, 1));
            actor.velocityX = Math.fround(ux * v);
            actor.velocityY = Math.fround(uy * v);
            actor.x = Math.fround(Math.max(4, Math.min(this.w - 4, actor.x + actor.velocityX)));
            actor.y = Math.fround(Math.max(4, Math.min(this.h - 4, actor.y + actor.velocityY)));
        }
    }
    /** @bloom output f32 */
    /** @bloom optimize */
    pack(p) {
        let k = 0;
        for (let i = this.count - 1; i >= 0; i--) {
            let t = this.#unit(i)?.kind;
            if (!t) continue;
            p[k++] = this.#unit(i).x;
            p[k++] = this.#unit(i).y;
            p[k++] = t <= 2 ? Math.sqrt(this.#unit(i).mass) * 1.65 + 5 : t === 3 ? 11 : 3 + this.#unit(i).mass * 0.75;
            p[k++] =
                (t === 4 ? 4 : this.#unit(i).flash && i ? 5 : t === 2 ? 2 + this.kind * 4 : t) +
                (t <= 2 && this.#unit(i).cooldown > 5 ? (10 - this.#unit(i).cooldown) * 0.125 : 0);
            p[k++] = this.#unit(i).velocityX;
            p[k++] = this.#unit(i).velocityY;
        }
        return k / 6;
    }
}
