import { Check, Collection, Entity, ManyToOne, OneToMany, PrimaryKey, Property, Rel } from "@mikro-orm/core"
import type { UserCoupon } from "../user_coupon/user_coupon.entities.js";

@Entity()
@Check({ name: 'coupon_discount_range_check', expression: 'discount >= 0 and discount <= 100' })
export class Coupon{
    @PrimaryKey()
    id?:number

    @Property({ type: 'decimal', precision: 5, scale: 2, runtimeType: 'number' })
    discount!: number;

    @Property({fieldName: 'expiringDate'})
    expiringDate!:Date

    @Property()
    status!:string

    @Property({ default: false })
    isWelcome: boolean = false;

    @Property({ default: false })
    isTemplate: boolean = false;

    /**
     * Cupón de bienvenida que reemplazó a este. Se usa para conservar el
     * historial de templates de bienvenida sin borrar los anteriores (los
     * UserCoupon ya asignados siguen apuntando a ellos).
     */
    @ManyToOne(() => Coupon, { nullable: true })
    replacedBy?: Rel<Coupon> | null;

    @Property({ type: 'datetime', nullable: true })
    replacedAt?: Date | null;

    // Relación con usuarios a través de tabla intermedia
    @OneToMany(() => 'UserCoupon', (userCoupon: UserCoupon) => userCoupon.coupon)
    userCoupons = new Collection<UserCoupon>(this);
} 