/** @bloom entity */
class Slime {
    x = 0.1;
    speed = 0.2;
    mass = 20;
    /** @bloom optimize */
    move() {
        this.x += this.speed;
        this.mass -= 0.1;
    }
}
function simulate() {
    const army = Array.from({ length: 100000 }, () => new Slime());
    let total = 0;
    for (const slime of army) {
        slime.move();
        total += slime.x * slime.mass;
    }
    return total;
}
