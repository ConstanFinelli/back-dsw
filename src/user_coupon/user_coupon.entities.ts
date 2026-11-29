import { Check, Entity, ManyToOne, PrimaryKey, Property, Rel } from "@mikro-orm/core";
import { User } from "../user/user.entities.js";
import { Coupon } from "../coupon/coupon.entities.js";

@Entity()
@Check({ name: 'user_coupon_discount_at_assignment_check', expression: 'discount_at_assignment >= 0 and discount_at_assignment <= 100' })
export class UserCoupon {
    @PrimaryKey()
    id?: number;

    // Relación con User - usando función de flecha para evitar imports circulares
    @ManyToOne(() => User, { nullable: false })
    user!: Rel<User>;

    // Relación con Coupon - usando función de flecha para evitar imports circulares
    @ManyToOne(() => Coupon, { nullable: false })
    coupon!: Rel<Coupon>;

    @Property({ onCreate: () => new Date() })
    assignedAt?: Date;

    @Property({ default: 'active' })
    status?: string; // 'active', 'used', 'expired'

    /**
     * Descuento porcentual (0-100) congelado al momento de asignar el cupón.
     * Evita que una edición posterior del template de bienvenida altere
     * cupones ya entregados.
     */
    @Property({ type: 'decimal', precision: 5, scale: 2, runtimeType: 'number' })
    discountAtAssignment!: number;

    @Property({ type: 'datetime', nullable: true })
    usedAt?: Date | null;
}
